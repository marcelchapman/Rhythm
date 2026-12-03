// Timing-only native copy. Production files, flags, checks and I/O order are preserved.
import { access, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import assert from "node:assert/strict";
import { MAX_FLAC_FILE_BYTES } from "../../src/shared/flac-limits.ts";
export async function buildStallNative(repo, directory) {
  let source = await readFile(path.join(repo, "native/publication.cc"), "utf8");
  const replace = (before, after) => {
    assert.equal(
      source.split(before).length - 1,
      1,
      "Native timing anchor changed",
    );
    source = source.replace(before, after);
  };
  replace("#include <chrono>", "#include <chrono>\n#include <time.h>");
  replace(
    "namespace {",
    `namespace {
struct ResearchMetric { double wall=0,cpu=0;size_t calls=0,bytes=0; };
thread_local ResearchMetric researchMetrics[8];
double researchCpu() { struct timespec t{};clock_gettime(CLOCK_THREAD_CPUTIME_ID,&t);return double(t.tv_sec)*1000+double(t.tv_nsec)/1e6; }
struct ResearchSample { std::chrono::steady_clock::time_point wall=std::chrono::steady_clock::now();double cpu=researchCpu(); };
void researchEnd(size_t index,const ResearchSample& start,size_t bytes=0) {
  auto& m=researchMetrics[index];m.calls++;m.bytes+=bytes;
  m.wall+=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-start.wall).count();m.cpu+=researchCpu()-start.cpu;
}
struct ResearchSpan {size_t index,bytes;ResearchSample start;ResearchSpan(size_t i,size_t b=0):index(i),bytes(b){}~ResearchSpan(){researchEnd(index,start,bytes);} };
`,
  );
  replace(
    "std::vector<uint8_t> readFile(int fd) {",
    "std::vector<uint8_t> readFile(int fd) {\n  ResearchSpan research(0);",
  );
  replace(
    "  std::vector<uint8_t> bytes(size_t(before.st_size)); size_t at=0;",
    "  ResearchSample allocation;\n  std::vector<uint8_t> bytes(size_t(before.st_size)); size_t at=0;\n  researchEnd(1,allocation,bytes.size());",
  );
  replace(
    "    auto n=pread(fd,bytes.data()+at,bytes.size()-at,off_t(at));",
    "    ResearchSample reading;\n    auto n=pread(fd,bytes.data()+at,bytes.size()-at,off_t(at));\n    researchEnd(2,reading,n>0?size_t(n):0);",
  );
  replace(
    "napi_value bytes(napi_env e,const std::vector<uint8_t>& data) {",
    "napi_value bytes(napi_env e,const std::vector<uint8_t>& data) {\n  ResearchSpan research(3,data.size());",
  );
  replace(
    "void writeAll(int fd,const uint8_t* bytes,size_t length) {",
    "void writeAll(int fd,const uint8_t* bytes,size_t length) {\n  ResearchSpan research(4,length);",
  );
  replace(
    '  { NativeSpan timing(activeTiming? &activeTiming->fsyncMs:nullptr); io(fsync(fd)==0,"fsync"); }',
    '  { ResearchSpan research(5);NativeSpan timing(activeTiming? &activeTiming->fsyncMs:nullptr); io(fsync(fd)==0,"fsync"); }',
  );
  replace(
    '  { NativeSpan timing(activeTiming? &activeTiming->fullfsyncMs:nullptr); io(fcntl(fd,F_FULLFSYNC)==0,"F_FULLFSYNC unavailable"); }',
    '  { ResearchSpan research(6);NativeSpan timing(activeTiming? &activeTiming->fullfsyncMs:nullptr); io(fcntl(fd,F_FULLFSYNC)==0,"F_FULLFSYNC unavailable"); }',
  );
  replace(
    "return pwrite(l->target.n,static_cast<uint8_t*>(candidate)+at,length,off_t(at));",
    "ResearchSpan research(7,length);return pwrite(l->target.n,static_cast<uint8_t*>(candidate)+at,length,off_t(at));",
  );
  replace(
    '    { NativeSpan span(activeTiming? &activeTiming->fsyncMs:nullptr); io(fsync(l->target.n)==0,"Flushing in-place metadata"); }',
    '    { ResearchSpan research(5);NativeSpan span(activeTiming? &activeTiming->fsyncMs:nullptr); io(fsync(l->target.n)==0,"Flushing in-place metadata"); }',
  );
  replace(
    "} // namespace",
    `napi_value researchReset(napi_env e,napi_callback_info) {
  for(auto& m:researchMetrics)m=ResearchMetric{};napi_value v;napi_get_undefined(e,&v);return v;
}
napi_value researchCounters(napi_env e,napi_callback_info) {
  const char* names[]={"readFile","vectorAllocate","pread","napiBufferCopy","writeAll","fsync","fullfsync","pwrite"};
  auto out=obj(e);for(size_t i=0;i<8;i++){auto row=obj(e);napi_value v;
    napi_create_double(e,researchMetrics[i].wall,&v);put(e,row,"wallMs",v);
    napi_create_double(e,researchMetrics[i].cpu,&v);put(e,row,"cpuMs",v);
    napi_create_double(e,double(researchMetrics[i].calls),&v);put(e,row,"calls",v);
    napi_create_double(e,double(researchMetrics[i].bytes),&v);put(e,row,"bytes",v);put(e,out,names[i],row);
  }return out;
}
} // namespace`,
  );
  replace(
    "  napi_property_descriptor methods[]={",
    `  napi_property_descriptor methods[]={
    {"researchReset",nullptr,researchReset,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"researchCounters",nullptr,researchCounters,nullptr,nullptr,nullptr,napi_default,nullptr},`,
  );
  const filename = path.join(directory, "publication-stall-research.cc");
  await writeFile(filename, source);
  let header;
  for (const candidate of [
    path.resolve(path.dirname(process.execPath), "../include/node"),
    "/usr/local/include/node",
    "/usr/include/node",
  ]) {
    try {
      await access(path.join(candidate, "node_api.h"));
      header = candidate;
      break;
    } catch {}
  }
  assert(header, "Existing Node-API headers are required");
  const binary = path.join(directory, "dist/native/publication.node");
  const flags = [
    "-std=c++17",
    "-O2",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-DNAPI_VERSION=8",
    `-DRIO_MAX_FLAC_BYTES=${MAX_FLAC_FILE_BYTES}`,
    `-I${header}`,
    "-bundle",
    "-undefined",
    "dynamic_lookup",
    "-mmacosx-version-min=13.0",
    "-arch",
    process.arch === "x64" ? "x86_64" : process.arch,
  ];
  execFileSync(process.env.CXX || "c++", [...flags, filename, "-o", binary], {
    stdio: "pipe",
  });
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  return {
    binarySha256: hash(await readFile(binary)),
    researchSourceSha256: hash(source),
    productionSourceSha256: hash(
      await readFile(path.join(repo, "native/publication.cc")),
    ),
    flags,
  };
}
