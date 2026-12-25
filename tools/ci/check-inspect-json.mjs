#!/usr/bin/env node
// Fail-closed schema stability guard for `ultra inspect --json`.
//
// Validates:
//   1. Exact versioned top-level key set and types (`schema_version === 1`).
//   2. Exact per-function key set and types (no missing keys, no silent drift/extra keys).
//   3. Exact nested shapes for `contracts`, `reclaim_heap`, `alloc_sites`, `range`, and optional `ir`/`asm`.
//   4. Live runs against `bench/index/suite.ultra` (all fns + `--fn q42 --ir --asm`) and `examples/ultracsv`.
//
// Usage:
//   node tools/ci/check-inspect-json.mjs --self-test
//   node tools/ci/check-inspect-json.mjs --ultra <path> [--lib-dir lib] [--summary-md <path>]

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const SCHEMA_VERSION = 1;

const TOP_LEVEL_KEYS = [
  "schema_version",
  "source",
  "arch",
  "function_count",
  "max_stack_bytes",
  "stack_has_cycle",
  "functions",
];

const FN_REQUIRED_KEYS = [
  "id",
  "name",
  "arity",
  "locals",
  "insns",
  "signature",
  "params",
  "return_type",
  "effects",
  "contracts",
  "stack_frame_bytes",
  "reclaim_heap",
  "alloc_sites",
  "range",
];

const CONTRACTS_KEYS = ["reclaim", "noalloc"];

const RECLAIM_HEAP_KEYS = [
  "reclaimable",
  "has_alloc",
  "category",
  "explain",
  "disqualifying_op",
];

const RECLAIM_CATEGORIES = new Set([
  "ro_scalar",
  "reclaim_scalar",
  "fresh_builder",
  "p0_mutator",
  "disqualified",
]);

const DISQ_ALLOWED_KEYS = new Set([
  "reason",
  "pc",
  "insn_index",
  "op",
  "op_name",
  "builtin_id",
  "builtin_name",
  "callee_id",
  "callee",
]);

const ALLOC_SITE_BUILTIN_KEYS = [
  "ir",
  "pc",
  "op",
  "op_name",
  "kind",
  "name",
  "builtin_id",
  "line",
];

const ALLOC_SITE_CALLEE_KEYS = [
  "ir",
  "pc",
  "op",
  "op_name",
  "kind",
  "name",
  "callee_id",
  "reclaim_category",
  "line",
];

const RANGE_KEYS = ["valid", "verified", "blocks", "live_slots", "facts"];
const RANGE_BB_KEYS = ["bb", "start_insn", "end_insn", "reachable", "slots"];
const RANGE_SLOT_REQUIRED_KEYS = ["slot", "lo", "hi", "zmask", "omask", "nonneg"];
const RANGE_SYM_KEYS = ["handle_slot", "kind", "offset"];
const IR_REQUIRED_KEYS = ["index", "pc", "op", "op_name", "dst", "a", "b"];
const IR_OPTIONAL_KEYS = new Set(["builtin", "callee"]);
const ASM_ALLOWED_KEYS = new Set(["arch", "ok", "bytes", "insns", "hex"]);
const VALID_ARCHES = new Set(["arm64", "x86_64"]);
const VALID_EFFECTS = new Set(["pure", "read", "write", "alloc", "io", "state", "trap", "custom"]);
const HEX64_RE = /^0x[0-9a-f]{16}$/;
const HEX_BYTES_RE = /^[0-9a-f]*$/;

function isPlainObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isInt(v) {
  return typeof v === "number" && Number.isInteger(v);
}

function checkExactKeys(obj, expected, ctx, errs) {
  const actual = Object.keys(obj);
  const expSet = new Set(expected);
  for (const k of expected) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) {
      errs.push(`${ctx}: missing required key "${k}"`);
    }
  }
  for (const k of actual) {
    if (!expSet.has(k)) {
      errs.push(`${ctx}: unexpected drifted key "${k}"`);
    }
  }
}

function validateAllocSite(site, ctx, errs) {
  if (!isPlainObj(site)) {
    errs.push(`${ctx}: expected object`);
    return;
  }
  if (site.kind === "builtin") {
    checkExactKeys(site, ALLOC_SITE_BUILTIN_KEYS, ctx, errs);
    if (site.op !== 45 || site.op_name !== "BUILTIN") {
      errs.push(`${ctx}: builtin alloc_site must have op=45, op_name="BUILTIN"`);
    }
    if (!isInt(site.builtin_id) || site.builtin_id < 0) {
      errs.push(`${ctx}.builtin_id: expected non-negative int`);
    }
  } else if (site.kind === "callee") {
    checkExactKeys(site, ALLOC_SITE_CALLEE_KEYS, ctx, errs);
    if (site.op !== 29 || site.op_name !== "CALL") {
      errs.push(`${ctx}: callee alloc_site must have op=29, op_name="CALL"`);
    }
    if (!isInt(site.callee_id) || site.callee_id < 0) {
      errs.push(`${ctx}.callee_id: expected non-negative int`);
    }
    if (!RECLAIM_CATEGORIES.has(site.reclaim_category)) {
      errs.push(`${ctx}.reclaim_category: invalid category "${site.reclaim_category}"`);
    }
  } else {
    errs.push(`${ctx}.kind: expected "builtin" or "callee", got ${JSON.stringify(site.kind)}`);
    return;
  }
  if (!isInt(site.ir) || site.ir < 0) errs.push(`${ctx}.ir: expected non-negative int`);
  if (!isInt(site.pc) || site.pc < 0) errs.push(`${ctx}.pc: expected non-negative int`);
  if (typeof site.name !== "string" || site.name.length === 0) {
    errs.push(`${ctx}.name: expected nonempty string`);
  }
  if (site.line !== null && (!isInt(site.line) || site.line < 1)) {
    errs.push(`${ctx}.line: expected positive int or null`);
  }
}

function validateRange(rng, ctx, errs) {
  if (!isPlainObj(rng)) {
    errs.push(`${ctx}: expected object`);
    return;
  }
  checkExactKeys(rng, RANGE_KEYS, ctx, errs);
  if (typeof rng.valid !== "boolean") errs.push(`${ctx}.valid: expected boolean`);
  if (typeof rng.verified !== "boolean") errs.push(`${ctx}.verified: expected boolean`);
  if (!isInt(rng.blocks) || rng.blocks < 0) errs.push(`${ctx}.blocks: expected non-negative int`);
  if (!isInt(rng.live_slots) || rng.live_slots < 0) errs.push(`${ctx}.live_slots: expected non-negative int`);
  if (!Array.isArray(rng.facts)) {
    errs.push(`${ctx}.facts: expected array`);
    return;
  }
  for (let i = 0; i < rng.facts.length; i++) {
    const bb = rng.facts[i];
    const bctx = `${ctx}.facts[${i}]`;
    if (!isPlainObj(bb)) {
      errs.push(`${bctx}: expected object`);
      continue;
    }
    checkExactKeys(bb, RANGE_BB_KEYS, bctx, errs);
    if (!isInt(bb.bb) || bb.bb < 0) errs.push(`${bctx}.bb: expected non-negative int`);
    if (!isInt(bb.start_insn) || bb.start_insn < 0) errs.push(`${bctx}.start_insn: expected non-negative int`);
    if (!isInt(bb.end_insn) || bb.end_insn < bb.start_insn) errs.push(`${bctx}.end_insn: expected int >= start_insn`);
    if (typeof bb.reachable !== "boolean") errs.push(`${bctx}.reachable: expected boolean`);
    if (!Array.isArray(bb.slots)) {
      errs.push(`${bctx}.slots: expected array`);
      continue;
    }
    for (let j = 0; j < bb.slots.length; j++) {
      const sl = bb.slots[j];
      const sctx = `${bctx}.slots[${j}]`;
      if (!isPlainObj(sl)) {
        errs.push(`${sctx}: expected object`);
        continue;
      }
      const allowed = Object.prototype.hasOwnProperty.call(sl, "sym")
        ? [...RANGE_SLOT_REQUIRED_KEYS, "sym"]
        : RANGE_SLOT_REQUIRED_KEYS;
      checkExactKeys(sl, allowed, sctx, errs);
      if (!isInt(sl.slot) || sl.slot < 0) errs.push(`${sctx}.slot: expected non-negative int`);
      if (typeof sl.lo !== "number" || !Number.isFinite(sl.lo)) errs.push(`${sctx}.lo: expected finite number`);
      if (typeof sl.hi !== "number" || !Number.isFinite(sl.hi)) errs.push(`${sctx}.hi: expected finite number`);
      if (typeof sl.zmask !== "string" || !HEX64_RE.test(sl.zmask)) {
        errs.push(`${sctx}.zmask: expected 0x + 16 lowercase hex chars, got ${JSON.stringify(sl.zmask)}`);
      }
      if (typeof sl.omask !== "string" || !HEX64_RE.test(sl.omask)) {
        errs.push(`${sctx}.omask: expected 0x + 16 lowercase hex chars, got ${JSON.stringify(sl.omask)}`);
      }
      if (typeof sl.nonneg !== "boolean") errs.push(`${sctx}.nonneg: expected boolean`);
      if (Object.prototype.hasOwnProperty.call(sl, "sym")) {
        if (!isPlainObj(sl.sym)) {
          errs.push(`${sctx}.sym: expected object`);
        } else {
          checkExactKeys(sl.sym, RANGE_SYM_KEYS, `${sctx}.sym`, errs);
          if (!isInt(sl.sym.handle_slot) || sl.sym.handle_slot < 0) {
            errs.push(`${sctx}.sym.handle_slot: expected non-negative int`);
          }
          if (sl.sym.kind !== "bytes_len" && sl.sym.kind !== "vec_len") {
            errs.push(`${sctx}.sym.kind: expected "bytes_len" or "vec_len"`);
          }
          if (!isInt(sl.sym.offset)) errs.push(`${sctx}.sym.offset: expected int`);
        }
      }
    }
  }
}

function validateReclaimHeap(rh, ctx, errs) {
  if (!isPlainObj(rh)) {
    errs.push(`${ctx}: expected object`);
    return;
  }
  checkExactKeys(rh, RECLAIM_HEAP_KEYS, ctx, errs);
  if (typeof rh.reclaimable !== "boolean") errs.push(`${ctx}.reclaimable: expected boolean`);
  if (typeof rh.has_alloc !== "boolean") errs.push(`${ctx}.has_alloc: expected boolean`);
  if (!RECLAIM_CATEGORIES.has(rh.category)) {
    errs.push(`${ctx}.category: invalid "${rh.category}"`);
  }
  if (rh.explain !== null && typeof rh.explain !== "string") {
    errs.push(`${ctx}.explain: expected string or null`);
  }
  if (rh.disqualifying_op !== null) {
    if (!isPlainObj(rh.disqualifying_op)) {
      errs.push(`${ctx}.disqualifying_op: expected object or null`);
    } else {
      const d = rh.disqualifying_op;
      if (typeof d.reason !== "string" || d.reason.length === 0) {
        errs.push(`${ctx}.disqualifying_op.reason: expected nonempty string`);
      }
      for (const k of Object.keys(d)) {
        if (!DISQ_ALLOWED_KEYS.has(k)) {
          errs.push(`${ctx}.disqualifying_op: unexpected key "${k}"`);
        }
      }
    }
  }
  if (rh.reclaimable && rh.disqualifying_op !== null) {
    errs.push(`${ctx}: reclaimable=true must have disqualifying_op=null`);
  }
}

function validateIr(ir, ctx, errs) {
  if (!Array.isArray(ir)) {
    errs.push(`${ctx}: expected array`);
    return;
  }
  for (let i = 0; i < ir.length; i++) {
    const ins = ir[i];
    const ictx = `${ctx}[${i}]`;
    if (!isPlainObj(ins)) {
      errs.push(`${ictx}: expected object`);
      continue;
    }
    for (const k of IR_REQUIRED_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(ins, k)) {
        errs.push(`${ictx}: missing required key "${k}"`);
      }
    }
    for (const k of Object.keys(ins)) {
      if (!IR_REQUIRED_KEYS.includes(k) && !IR_OPTIONAL_KEYS.has(k)) {
        errs.push(`${ictx}: unexpected key "${k}"`);
      }
    }
    if (!isInt(ins.index) || ins.index !== i) errs.push(`${ictx}.index: expected ${i}`);
    if (!isInt(ins.pc) || ins.pc < 0) errs.push(`${ictx}.pc: expected non-negative int`);
    if (!isInt(ins.op) || ins.op < 0) errs.push(`${ictx}.op: expected non-negative int`);
    if (typeof ins.op_name !== "string" || ins.op_name.length === 0) {
      errs.push(`${ictx}.op_name: expected nonempty string`);
    }
  }
}

function validateAsm(asm, ctx, errs) {
  if (!isPlainObj(asm)) {
    errs.push(`${ctx}: expected object`);
    return;
  }
  for (const k of Object.keys(asm)) {
    if (!ASM_ALLOWED_KEYS.has(k)) errs.push(`${ctx}: unexpected key "${k}"`);
  }
  if (!VALID_ARCHES.has(asm.arch)) errs.push(`${ctx}.arch: invalid "${asm.arch}"`);
  if (typeof asm.ok !== "boolean") errs.push(`${ctx}.ok: expected boolean`);
  if (!isInt(asm.bytes) || asm.bytes < 0) errs.push(`${ctx}.bytes: expected non-negative int`);
  if (asm.ok) {
    if (typeof asm.hex !== "string" || !HEX_BYTES_RE.test(asm.hex) || asm.hex.length !== asm.bytes * 2) {
      errs.push(`${ctx}.hex: expected ${asm.bytes * 2} lowercase hex chars`);
    }
    if (asm.arch === "arm64" && (!isInt(asm.insns) || asm.insns * 4 !== asm.bytes)) {
      errs.push(`${ctx}.insns: expected bytes/4 for arm64`);
    }
  }
}

export function validateInspectDoc(doc, { expectIr = false, expectAsm = false } = {}) {
  const errs = [];
  if (!isPlainObj(doc)) {
    return ["root: expected JSON object"];
  }
  checkExactKeys(doc, TOP_LEVEL_KEYS, "root", errs);
  if (doc.schema_version !== SCHEMA_VERSION) {
    errs.push(`root.schema_version: expected ${SCHEMA_VERSION}, got ${JSON.stringify(doc.schema_version)}`);
  }
  if (typeof doc.source !== "string" || doc.source.length === 0) {
    errs.push("root.source: expected nonempty string");
  }
  if (!VALID_ARCHES.has(doc.arch)) {
    errs.push(`root.arch: expected "arm64" or "x86_64", got ${JSON.stringify(doc.arch)}`);
  }
  if (!isInt(doc.function_count) || doc.function_count < 0) {
    errs.push("root.function_count: expected non-negative int");
  }
  if (!isInt(doc.max_stack_bytes) || doc.max_stack_bytes < 0) {
    errs.push("root.max_stack_bytes: expected non-negative int");
  }
  if (typeof doc.stack_has_cycle !== "boolean") {
    errs.push("root.stack_has_cycle: expected boolean");
  }
  if (!Array.isArray(doc.functions)) {
    errs.push("root.functions: expected array");
    return errs;
  }
  if (doc.functions.length !== doc.function_count) {
    errs.push(`root.function_count=${doc.function_count} != functions.length=${doc.functions.length}`);
  }

  const expectedFnKeys = [...FN_REQUIRED_KEYS];
  if (expectIr) expectedFnKeys.push("ir");
  if (expectAsm) expectedFnKeys.push("asm");

  for (let i = 0; i < doc.functions.length; i++) {
    const fn = doc.functions[i];
    const fctx = `functions[${i}](${isPlainObj(fn) && typeof fn.name === "string" ? fn.name : "?"})`;
    if (!isPlainObj(fn)) {
      errs.push(`${fctx}: expected object`);
      continue;
    }
    checkExactKeys(fn, expectedFnKeys, fctx, errs);
    if (!isInt(fn.id) || fn.id < 0) errs.push(`${fctx}.id: expected non-negative int`);
    if (typeof fn.name !== "string" || fn.name.length === 0) errs.push(`${fctx}.name: expected nonempty string`);
    if (!isInt(fn.arity) || fn.arity < 0) errs.push(`${fctx}.arity: expected non-negative int`);
    if (!isInt(fn.locals) || fn.locals < 0) errs.push(`${fctx}.locals: expected non-negative int`);
    if (!isInt(fn.insns) || fn.insns < 0) errs.push(`${fctx}.insns: expected non-negative int`);
    if (typeof fn.signature !== "string" || !fn.signature.startsWith("fn ")) {
      errs.push(`${fctx}.signature: expected string starting with "fn "`);
    }
    if (!Array.isArray(fn.params) || fn.params.length !== fn.arity || !fn.params.every((p) => typeof p === "string")) {
      errs.push(`${fctx}.params: expected string[${fn.arity}]`);
    }
    if (typeof fn.return_type !== "string" || fn.return_type.length === 0) {
      errs.push(`${fctx}.return_type: expected nonempty string`);
    }
    if (!Array.isArray(fn.effects) || fn.effects.length === 0 || !fn.effects.every((e) => VALID_EFFECTS.has(e))) {
      errs.push(`${fctx}.effects: expected nonempty array of valid effects`);
    }
    if (!isPlainObj(fn.contracts)) {
      errs.push(`${fctx}.contracts: expected object`);
    } else {
      checkExactKeys(fn.contracts, CONTRACTS_KEYS, `${fctx}.contracts`, errs);
      if (typeof fn.contracts.reclaim !== "boolean") errs.push(`${fctx}.contracts.reclaim: expected boolean`);
      if (typeof fn.contracts.noalloc !== "boolean") errs.push(`${fctx}.contracts.noalloc: expected boolean`);
    }
    if (!isInt(fn.stack_frame_bytes) || fn.stack_frame_bytes < 0) {
      errs.push(`${fctx}.stack_frame_bytes: expected non-negative int`);
    }
    validateReclaimHeap(fn.reclaim_heap, `${fctx}.reclaim_heap`, errs);
    if (!Array.isArray(fn.alloc_sites)) {
      errs.push(`${fctx}.alloc_sites: expected array`);
    } else {
      for (let j = 0; j < fn.alloc_sites.length; j++) {
        validateAllocSite(fn.alloc_sites[j], `${fctx}.alloc_sites[${j}]`, errs);
      }
      if (fn.reclaim_heap?.has_alloc === true && fn.alloc_sites.length === 0) {
        errs.push(`${fctx}: reclaim_heap.has_alloc=true but alloc_sites is empty`);
      }
    }
    validateRange(fn.range, `${fctx}.range`, errs);
    if (expectIr) validateIr(fn.ir, `${fctx}.ir`, errs);
    if (expectAsm) validateAsm(fn.asm, `${fctx}.asm`, errs);
  }
  return errs;
}

function makeValidSample({ withIr = false, withAsm = false } = {}) {
  const fn = {
    id: 0,
    name: "sample_fn",
    arity: 1,
    locals: 4,
    insns: 2,
    signature: "fn sample_fn (p0: i64) -> i64 effects(read,write,alloc)",
    params: ["i64"],
    return_type: "i64",
    effects: ["read", "write", "alloc"],
    contracts: { reclaim: true, noalloc: false },
    stack_frame_bytes: 32,
    reclaim_heap: {
      reclaimable: true,
      has_alloc: true,
      category: "reclaim_scalar",
      explain: null,
      disqualifying_op: null,
    },
    alloc_sites: [
      {
        ir: 0,
        pc: 0,
        op: 45,
        op_name: "BUILTIN",
        kind: "builtin",
        name: "bytes_new",
        builtin_id: 1,
        line: 2,
      },
    ],
    range: {
      valid: true,
      verified: true,
      blocks: 1,
      live_slots: 1,
      facts: [
        {
          bb: 0,
          start_insn: 0,
          end_insn: 2,
          reachable: true,
          slots: [
            {
              slot: 1,
              lo: 0,
              hi: 15,
              zmask: "0xfffffffffffffff0",
              omask: "0x0000000000000000",
              nonneg: true,
            },
          ],
        },
      ],
    },
  };
  if (withIr) {
    fn.ir = [
      { index: 0, pc: 0, op: 45, op_name: "BUILTIN", dst: 1, a: 1, b: 1, builtin: "bytes_new" },
      { index: 1, pc: 4, op: 30, op_name: "RET", dst: 1, a: 0, b: 0 },
    ];
  }
  if (withAsm) {
    fn.asm = { arch: "arm64", ok: true, bytes: 8, insns: 2, hex: "000080d2c0035fd6" };
  }
  return {
    schema_version: 1,
    source: "sample.ultra",
    arch: "arm64",
    function_count: 1,
    max_stack_bytes: 32,
    stack_has_cycle: false,
    functions: [fn],
  };
}

function runSelfTest() {
  const cases = [
    ["valid base doc", makeValidSample(), {}, true],
    ["valid doc with ir+asm", makeValidSample({ withIr: true, withAsm: true }), { expectIr: true, expectAsm: true }, true],
    [
      "reject drifted top-level key",
      { ...makeValidSample(), extra_drift: 1 },
      {},
      false,
    ],
    [
      "reject wrong schema_version",
      { ...makeValidSample(), schema_version: 2 },
      {},
      false,
    ],
    [
      "reject missing contracts key",
      (() => {
        const d = makeValidSample();
        delete d.functions[0].contracts;
        return d;
      })(),
      {},
      false,
    ],
    [
      "reject drifted contracts key",
      (() => {
        const d = makeValidSample();
        d.functions[0].contracts.extra = true;
        return d;
      })(),
      {},
      false,
    ],
    [
      "reject unexpected ir when not requested",
      makeValidSample({ withIr: true }),
      { expectIr: false },
      false,
    ],
    [
      "reject bad alloc_sites element",
      (() => {
        const d = makeValidSample();
        d.functions[0].alloc_sites[0].line = 0;
        return d;
      })(),
      {},
      false,
    ],
    [
      "reject malformed zmask hex",
      (() => {
        const d = makeValidSample();
        d.functions[0].range.facts[0].slots[0].zmask = "0x1234";
        return d;
      })(),
      {},
      false,
    ],
    [
      "reject has_alloc=true with empty alloc_sites",
      (() => {
        const d = makeValidSample();
        d.functions[0].alloc_sites = [];
        return d;
      })(),
      {},
      false,
    ],
  ];

  for (const [label, doc, opts, shouldPass] of cases) {
    const errs = validateInspectDoc(doc, opts);
    const passed = errs.length === 0;
    if (passed !== shouldPass) {
      console.error(`check-inspect-json self-test FAIL (${label}): expected pass=${shouldPass}, got errs=${JSON.stringify(errs)}`);
      process.exit(1);
    }
  }
  console.log(`check-inspect-json self-test PASS (${cases.length}/${cases.length} cases verified)`);
}

function runInspect(ultraBin, args) {
  const t0 = performance.now();
  const stdout = execFileSync(ultraBin, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const ms = performance.now() - t0;
  const doc = JSON.parse(stdout);
  return { doc, bytes: Buffer.byteLength(stdout, "utf8"), ms };
}

function main() {
  const argv = process.argv.slice(2);
  let ultraBin = "ultra";
  let libDir = "lib";
  let selfTest = false;
  let summaryMd = "";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--self-test") {
      selfTest = true;
    } else if (a === "--ultra") {
      ultraBin = argv[++i] || "";
    } else if (a === "--lib-dir") {
      libDir = argv[++i] || "";
    } else if (a === "--summary-md") {
      summaryMd = argv[++i] || "";
    } else {
      console.error(`check-inspect-json: unknown argument "${a}"`);
      process.exit(2);
    }
  }

  if (selfTest) {
    runSelfTest();
    return;
  }

  if (!ultraBin) {
    console.error("check-inspect-json: --ultra requires a path");
    process.exit(2);
  }

  const targets = [
    {
      label: "bench/index/suite.ultra",
      args: ["inspect", "--json", "--lib-dir", libDir, "bench/index/suite.ultra"],
      opts: { expectIr: false, expectAsm: false },
      extraCheck: (doc) => {
        if (doc.function_count < 90) return `expected >=90 functions, got ${doc.function_count}`;
        return null;
      },
    },
    {
      label: "bench/index/suite.ultra (--fn q42 --ir --asm)",
      args: ["inspect", "--json", "--fn", "q42", "--ir", "--asm", "--lib-dir", libDir, "bench/index/suite.ultra"],
      opts: { expectIr: true, expectAsm: true },
      extraCheck: (doc) => {
        if (doc.function_count !== 1) return `expected 1 function, got ${doc.function_count}`;
        const f = doc.functions[0];
        if (f.name !== "q42") return `expected fn q42, got ${f.name}`;
        if (!f.reclaim_heap.reclaimable) return "expected q42 reclaimable=true";
        if (f.alloc_sites.length < 1) return "expected q42 alloc_sites >= 1";
        return null;
      },
    },
    {
      label: "examples/ultracsv",
      args: ["inspect", "--json", "--lib-dir", libDir, "examples/ultracsv"],
      opts: { expectIr: false, expectAsm: false },
      extraCheck: (doc) => {
        if (doc.function_count < 50) return `expected >=50 functions, got ${doc.function_count}`;
        const f = doc.functions.find((x) => x.name === "csv_read_stdin");
        if (!f) return "missing csv_read_stdin";
        if (f.reclaim_heap.disqualifying_op?.builtin_name !== "io_read") {
          return `expected csv_read_stdin disqualifying builtin io_read, got ${JSON.stringify(f.reclaim_heap.disqualifying_op)}`;
        }
        if (f.alloc_sites.length < 1) return "expected csv_read_stdin alloc_sites >= 1";
        return null;
      },
    },
  ];

  const results = [];
  for (const t of targets) {
    const { doc, bytes, ms } = runInspect(ultraBin, t.args);
    const errs = validateInspectDoc(doc, t.opts);
    const extraErr = t.extraCheck ? t.extraCheck(doc) : null;
    if (extraErr) errs.push(extraErr);
    if (errs.length > 0) {
      console.error(`inspect-json-guard FAIL on ${t.label}:`);
      for (const e of errs.slice(0, 20)) console.error(`  - ${e}`);
      process.exit(1);
    }
    const totalAllocSites = doc.functions.reduce((acc, f) => acc + f.alloc_sites.length, 0);
    results.push({ label: t.label, fns: doc.function_count, sites: totalAllocSites, bytes, ms });
  }

  const summary = results
    .map((r) => `${r.label}: fns=${r.fns} alloc_sites=${r.sites} bytes=${r.bytes} (${r.ms.toFixed(1)}ms)`)
    .join("; ");
  console.log(`inspect-json-guard PASS (schema_v${SCHEMA_VERSION}): ${summary}`);

  if (summaryMd) {
    const line = `- **inspect-json-guard** (schema v${SCHEMA_VERSION}): PASS — ${summary}\n`;
    fs.appendFileSync(summaryMd, line, "utf8");
  }
}

if (import.meta.url === `file://${path.resolve(process.argv[1] || "")}`) {
  main();
}
