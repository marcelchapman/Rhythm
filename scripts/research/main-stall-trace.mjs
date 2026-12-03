// Loaded only by the temporary application copy built by metadata-main-stalls.mjs.
import * as module from "node:module";
import { isMainThread } from "node:worker_threads";
import { PerformanceObserver } from "node:perf_hooks";
import { performance } from "node:perf_hooks";

const builtin = (name) =>
  process.getBuiltinModule(name) ?? process.getBuiltinModule("node:" + name);
const cpuNow = () => process.threadCpuUsage();
const cpuElapsed = (before) => {
  const after = cpuNow();
  return (after.user + after.system - before.user - before.system) / 1000;
};
class Trace {
  active = false;
  stack = [];
  begin() {
    this.spans = [];
    this.groups = new Map();
    this.gaps = [];
    this.markers = [];
    this.serial = 0;
    this.started = performance.now();
    this.previous = this.started;
    this.phase = "handler-entry";
    this.tickCount = 0;
    this.maxGapMs = 0;
    this.active = true;
    this.timer = setInterval(() => this.tick(), 5);
  }
  tick() {
    const now = performance.now();
    const gap = {
      startMs: this.previous - this.started,
      endMs: now - this.started,
      gapMs: now - this.previous,
    };
    this.maxGapMs = Math.max(this.maxGapMs, gap.gapMs);
    if (gap.gapMs >= 20) this.gaps.push(gap);
    this.previous = now;
    this.tickCount++;
  }
  mark(name) {
    if (!this.active) return;
    this.phase = name;
    this.markers.push({ name, atMs: performance.now() - this.started });
  }
  sync(label, run, detail) {
    if (!this.active) return run();
    const parent = this.stack.at(-1);
    const item = {
      id: ++this.serial,
      parentId: parent?.id ?? null,
      label,
      phase: this.phase,
      startMs: performance.now() - this.started,
      childMs: 0,
      childCpuMs: 0,
    };
    this.stack.push(item);
    const startedCpu = cpuNow();
    try {
      return run();
    } finally {
      const cpuMs = cpuElapsed(startedCpu);
      const endMs = performance.now() - this.started;
      this.stack.pop();
      item.endMs = endMs;
      item.wallMs = endMs - item.startMs;
      item.cpuMs = cpuMs;
      item.selfMs = Math.max(0, item.wallMs - item.childMs);
      item.selfCpuMs = Math.max(0, cpuMs - item.childCpuMs);
      if (parent) {
        parent.childMs += item.wallMs;
        parent.childCpuMs += cpuMs;
      }
      const group = this.groups.get(label) ?? {
        calls: 0,
        wallMs: 0,
        selfMs: 0,
        cpuMs: 0,
        selfCpuMs: 0,
        maxMs: 0,
      };
      group.calls++;
      group.wallMs += item.wallMs;
      group.selfMs += item.selfMs;
      group.cpuMs += cpuMs;
      group.selfCpuMs += item.selfCpuMs;
      group.maxMs = Math.max(group.maxMs, item.wallMs);
      this.groups.set(label, group);
      if (item.wallMs >= 0.05 || label.startsWith("native.")) {
        if (detail) item.detail = detail();
        this.spans.push(item);
      }
    }
  }
  end() {
    this.tick();
    clearInterval(this.timer);
    this.active = false;
    return {
      wallMs: performance.now() - this.started,
      maxGapMs: this.maxGapMs,
      tickCount: this.tickCount,
      gaps: this.gaps,
      groups: Object.fromEntries(this.groups),
      spans: this.spans,
      markers: this.markers,
      started: this.started,
    };
  }
}
export const trace = new Trace();
export function nativeFacade(native) {
  const facade = {};
  for (const name of Object.getOwnPropertyNames(native)) {
    if (name.startsWith("research")) continue;
    const original = native[name];
    facade[name] =
      typeof original !== "function"
        ? original
        : (...args) => {
            let counters;
            return trace.sync(
              "native." + name,
              () => {
                native.researchReset();
                try {
                  return Reflect.apply(original, native, args);
                } finally {
                  counters = native.researchCounters();
                }
              },
              () => counters,
            );
          };
  }
  return facade;
}
export function traceMethods(prototype, names, prefix) {
  for (const name of names) {
    const original = prototype[name];
    prototype[name] = function (...args) {
      return trace.sync(prefix + name, () =>
        Reflect.apply(original, this, args),
      );
    };
  }
}
function wrap(object, name, label, test = () => true) {
  const original = object[name];
  function wrapped(...args) {
    if (!test(args)) return Reflect.apply(original, this, args);
    return trace.sync(label, () => Reflect.apply(original, this, args));
  }
  Object.assign(wrapped, original);
  object[name] = wrapped;
}
if (isMainThread) {
  globalThis.rioStallLab = trace;
  const crypto = builtin("crypto");
  wrap(crypto.Hash.prototype, "update", "crypto.hash.update");
  wrap(crypto.Hash.prototype, "digest", "crypto.hash.digest");
  for (const name of ["from", "alloc", "allocUnsafe", "allocUnsafeSlow"])
    wrap(
      Buffer,
      name,
      "buffer." + name,
      (args) =>
        (typeof args[0] === "number" ? args[0] : (args[0]?.byteLength ?? 0)) >=
        1024 * 1024,
    );
  wrap(globalThis, "structuredClone", "js.structuredClone");
  wrap(JSON, "stringify", "js.JSON.stringify");
  const fs = builtin("fs");
  wrap(fs.realpathSync, "native", "fs.realpathSync.native");
  for (const name of [
    "lstatSync",
    "fstatSync",
    "readFileSync",
    "readSync",
    "writeSync",
    "fsyncSync",
    "readdirSync",
  ])
    wrap(fs, name, "fs." + name);
  const threads = builtin("worker_threads");
  const Worker = threads.Worker;
  threads.Worker = new Proxy(Worker, {
    construct(target, args, newTarget) {
      return trace.sync("worker.construct", () =>
        Reflect.construct(target, args, newTarget),
      );
    },
  });
  wrap(Worker.prototype, "postMessage", "worker.postMessage");
  const { DatabaseSync } = builtin("sqlite");
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    const kind =
      /^\s*(BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/.exec(sql)?.[1] ?? "other";
    return trace.sync("sqlite.exec." + kind, () => exec.call(this, sql));
  };
  const prepare = DatabaseSync.prototype.prepare;
  const seen = new WeakSet();
  DatabaseSync.prototype.prepare = function (...args) {
    const statement = trace.sync("sqlite.prepare", () =>
      Reflect.apply(prepare, this, args),
    );
    const prototype = Object.getPrototypeOf(statement);
    if (!seen.has(prototype)) {
      seen.add(prototype);
      traceMethods(prototype, ["run", "get", "all"], "sqlite.statement.");
    }
    return statement;
  };
  module.syncBuiltinESMExports();
  const gc = [];
  new PerformanceObserver((list) => {
    for (const event of list.getEntries())
      gc.push({
        startMs: event.startTime,
        wallMs: event.duration,
        kind: event.detail.kind,
      });
    if (gc.length > 2000) gc.splice(0, gc.length - 2000);
  }).observe({ entryTypes: ["gc"] });
  trace.gcSince = (start, end) =>
    gc
      .filter((event) => event.startMs >= start && event.startMs < end)
      .map((event) => ({ ...event, startMs: event.startMs - start }));
}
