#!/usr/bin/env node
"use strict";

// Source-first inventory for PLAUD speaker turns. Evidence of a binding is
// not evidence of equivalent meaning: a separate editorial read is required.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { TextDecoder } = require("node:util");
const schema = "asr.dialogue-plan.v1";
const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const nonempty = value => typeof value === "string" && !!value.trim();
function check(condition, why) { if (!condition) throw new Error(why); }
function read(ref) {
  check(ref && path.isAbsolute(ref.path) && fs.lstatSync(ref.path).isFile(), "Expected a regular absolute artifact");
  const b = fs.readFileSync(ref.path);
  check(b.length && ref.bytes === b.length && digest(b) === ref.sha256, "Dialogue artifact changed");
  return new TextDecoder("utf8", { fatal: true }).decode(b);
}
function turns(text) {
  const result = new Map();
  let label;
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (/^##\s+/.test(line)) label = line;
    const m = line.match(/^(\[\d+:\d\d:\d\d\s*-\s*\d+:\d\d:\d\d\])\s*(.*)$/);
    if (m && label) result.set(i + 1, { label, stamp: m[1], text: m[2] });
  }
  return result;
}
function validatePlan(index, plan, original) {
  check(plan.schema === schema && plan.workflowRunId === index.workflowRunId && nonempty(plan.workflowRunId)
    && plan.transcriptSha256 === index.transcript.sha256, "Dialogue plan run or transcript mismatch");
  const refined = turns(read(plan.refined));
  check(original.size > 0 && refined.size === original.size && plan.refined.path !== index.transcript.path,
    "Provide a separate turn-preserving refinement");
  const covered = new Set(), excluded = new Set(), ids = new Map();
  for (const [n, t] of original) {
    const r = refined.get(n);
    check(r && r.stamp === t.stamp && r.label === t.label && nonempty(r.text), "Changed or lost speaker turn L" + n);
  }
  for (const e of plan.exclusions) {
    check(original.has(e.line) && !excluded.has(e.line) && nonempty(e.reason) &&
      ["non_substantive", "mode_excluded", "out_of_scope", "duplicate", "unintelligible"].includes(e.kind)
      && !e.materialToDecision, "Invalid turn exclusion L" + e.line);
    excluded.add(e.line);
  }
  for (const u of plan.units) {
    check(nonempty(u.id) && !ids.has(u.id) && nonempty(u.point) && nonempty(u.speaker)
      && Array.isArray(u.lines) && u.lines.length && new Set(u.lines).size === u.lines.length
      && !("notesRefs" in u) && !("notesLocation" in u), "Invalid source unit " + u.id);
    for (const n of u.lines) {
      check(original.has(n) && !excluded.has(n), "Missing or excluded speech L" + n);
      covered.add(n);
    }
    if (u.replyTo) check(ids.has(u.replyTo) && Math.min(...ids.get(u.replyTo).lines) < Math.min(...u.lines),
      "Reply must follow its question " + u.id);
    check(u.keep === undefined || Array.isArray(u.keep), "Invalid original expressions " + u.id);
    for (const q of u.keep ?? []) check(nonempty(q) && u.lines.some(n => original.get(n).text.includes(q)),
      "Verbatim anchor absent from source " + u.id);
    ids.set(u.id, u);
  }
  for (const e of plan.exclusions) if (e.kind === "duplicate") check(ids.has(e.duplicateOf), "Unknown duplicate target");
  for (const n of original.keys()) check(covered.has(n) || excluded.has(n), "Unreviewed turn L" + n);
  check(ids.size > 0, "Empty dialogue inventory");
}
function seal(index, draft, output) {
  check(!index.claims?.length && !index.dialoguePlan && path.isAbsolute(output), "Seal source units before drafting");
  const plan = { schema, sealedAt: Date.now(), workflowRunId: index.workflowRunId, transcriptSha256: index.transcript.sha256,
    refined: draft.refined, units: draft.units, exclusions: draft.exclusions };
  validatePlan(index, plan, turns(read(index.transcript)));
  const bytes = Buffer.from(JSON.stringify(plan) + "\n");
  fs.writeFileSync(output, bytes, { flag: "wx", mode: 0o600 });
  return { path: output, sha256: digest(bytes), bytes: bytes.length };
}
function checkDialogue(index, notes, sourceText, strict) {
  const original = turns(sourceText);
  if (!index.dialoguePlan) {
    check(!strict || !original.size, "Missing source-first dialogue plan. Run notes-dialogue.cjs seal before writing notes");
    return original.size ? "legacy-unverified" : "not-applicable";
  }
  check(index.transcript, "A dialogue plan requires the canonical transcript");
  const plan = JSON.parse(read(index.dialoguePlan));
  validatePlan(index, plan, original);
  check(Number.isSafeInteger(plan.sealedAt) && plan.sealedAt >= 0 &&
    plan.sealedAt <= Math.ceil(fs.statSync(notes.path).mtimeMs), "Notes predate the sealed inventory");
  const source = index.sources.find(s => s.role === "current_transcript" && s.sha256 === plan.transcriptSha256);
  check(source, "Missing canonical dialogue source");
  const units = new Map(plan.units.map(u => [u.id, u]));
  const destinations = new Map();
  for (const c of index.claims) {
    const refs = c.sourceRefs.filter(r => r.sourceId === source.sourceId);
    if (!refs.length) continue;
    const u = units.get(c.claimId);
    check(u && !destinations.has(u.id) && u.point === c.statement && u.speaker === c.subject,
      "Unknown or rewritten source unit " + c.claimId);
    const lines = new Set();
    for (const r of refs) {
      check(r.start === undefined && r.end === undefined && Array.isArray(r.lines), "Use explicit speech lines " + u.id);
      const [a,b=a] = r.lines;
      for (const n of original.keys()) if (a <= n && n <= b) lines.add(n);
    }
    check(lines.size === u.lines.length && u.lines.every(n => lines.has(n)), "Different speech turns " + u.id);
    // A whole-document range must not be used to fake adjacency.
    for (const r of c.notesRefs) check(r.lines.at(-1) - r.lines[0] === r.quote.split(/\r?\n/).length - 1,
      "Use only the exact lines of each dialogue excerpt " + u.id);
    const quotes = c.notesRefs.map(r => r.quote);
    for (const q of u.keep ?? []) check(quotes.some(text => text.includes(q)), "Omitted original expression " + u.id);
    destinations.set(u.id, c.notesRefs);
  }
  for (const u of plan.units) {
    const refs = destinations.get(u.id);
    check(refs, "Missing source unit " + u.id);
    if (u.replyTo) check(refs.some(r => destinations.get(u.replyTo).some(q =>
      q.lines[0] <= r.lines[0] && r.lines[0] - q.lines.at(-1) <= 2)), "Separated question and response " + u.id);
  }
  return "bound";
}
if (require.main === module) {
  try {
    const [cmd, indexFile, draftFile, output] = process.argv.slice(2);
    check(cmd === "seal" && output, "Usage: notes-dialogue.cjs seal index.json draft.json /absolute/plan.json");
    const json = f => JSON.parse(fs.readFileSync(f, "utf8"));
    console.log(JSON.stringify(seal(json(indexFile), json(draftFile), output)));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { turns, seal, checkDialogue };
