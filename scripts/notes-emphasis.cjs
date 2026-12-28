#!/usr/bin/env node
"use strict";
// A reviewer chooses meaningful sentences before formatting. This verifies
// their literal survival, not their relevance, accuracy or completeness.
const fs = require("node:fs");
const { TextDecoder } = require("node:util");
function checkEmphasis(markdown, plan) {
  const selected = plan?.quotes;
  if (!Array.isArray(selected) || selected.some(q => typeof q !== "string" || !q.trim() || /[\r\n]/.test(q)))
    throw Error("Provide a quotes array of exact single-line excerpts");
  if (selected.length ? plan.reason != null : typeof plan.reason !== "string" || !plan.reason.trim())
    throw Error("Give a reason only when no highlights were selected");
  const actual = [];
  let fence, front = false, comment = false;
  for (const [i,line] of markdown.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    if (i === 0 && line.trim() === "---") { front = true; continue; }
    if (front) { if (/^(?:---|\.\.\.)\s*$/.test(line)) front = false; continue; }
    if (fence) {
      if (fence.test(line)) fence = null;
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (open && !comment) {
      fence = new RegExp("^ {0,3}" + open[1][0] + "{" + open[1].length + ",}\\s*$");
      continue;
    }
    let body = line;
    if (comment) {
      const end = body.indexOf("-->");
      if (end < 0) continue;
      body = body.slice(end + 3);
      comment = false;
    }
    body = body.replace(/<!--.*?-->/g,"").replace(/(`+).*?\1/g,"");
    if (body.includes("<!--")) { comment = true; body = body.split("<!--")[0]; }
    if (!/<\/?u\b/i.test(body)) continue;
    if (/^\s*(?:#{1,6}\s|参会人\s*[：:]|\|)/.test(body) || /^(?: {4}|\t)(?!\s*[-*+]\s)/.test(body)
        || /\\<\/?u>/i.test(body)) throw Error("Use visible body text only at line " + (i+1));
    const rest = body.replace(/<u>([^<>]+)<\/u>/g, (_, text) => {
      if (!text.trim()) throw Error("Empty underline at line " + (i+1));
      actual.push(text);
      return "";
    });
    if (/<\/?u\b/i.test(rest)) throw Error("Malformed or nested underline at line " + (i+1));
  }
  if (JSON.stringify(actual.slice().sort()) !== JSON.stringify(selected.slice().sort()))
    throw Error("Underlined body text differs from the reviewer's selection");
  return { ok: true, count: actual.length };
}
if (require.main === module) {
  const read = file => new TextDecoder("utf-8", {fatal:true}).decode(fs.readFileSync(file));
  try {
    const [notes, plan] = process.argv.slice(2);
    if (!notes || !plan) throw Error("Usage: notes-emphasis.cjs notes.md emphasis.json");
    console.log(JSON.stringify(checkEmphasis(read(notes), JSON.parse(read(plan)))));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { checkEmphasis };
