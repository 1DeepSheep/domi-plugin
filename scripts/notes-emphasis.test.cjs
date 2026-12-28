"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { checkEmphasis: check } = require("./notes-emphasis.cjs");
const { formatNotesMarkdown } = require("./notes-format.cjs");
test("project and non-project selections survive the Markdown formatter", () => {
  for (const [mode, title, quote] of [["A","产品","交付周期由两周降至三天。"], ["B","会议决定","若测试通过，周五由产品组发布。"]]) {
    const input = "#### 访谈\n参会人：甲\n#### 一、"+title+"\n- **结论。** <u>"+quote+"</u>\n";
    const out = formatNotesMarkdown(input, {mode,profile:"structured-notes"}).markdown;
    assert.equal(check(out, {quotes:[quote]}).count,1);
    assert.throws(()=>check(out.replace(/<\/?u>/g,"**"), {quotes:[quote]}));
    assert.throws(()=>check(out.replace(quote,quote.slice(2)), {quotes:[quote]}));
  }
});
test("reject decorative, hidden or malformed markup and unreviewed omissions", () => {
  const q = "决定延期。", tag = "<u>"+q+"</u>";
  for (const input of ["#### "+tag, "参会人："+tag, "`"+tag+"`","<!--"+tag+"-->","~~~\n"+tag+"\n~~~",
    "\\"+tag, tag+tag, "<u>"+tag+"</u>",tag+"<u>",tag+"<u> </u>",tag+"<u>另一个观点。</u>"]) {
    assert.throws(()=>check(input,{quotes:[q]}),input);
  }
  assert.throws(()=>check("简短问候",{quotes:[]}));
  assert.equal(check("简短问候",{quotes:[],reason:"只有问候，无实质判断或行动。"}).count,0);
});
