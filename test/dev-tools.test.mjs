import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const root = new URL("../", import.meta.url);

test("Dev Tools loads local utilities without header permissions or a worker", () => {
  const manifest = JSON.parse(readFileSync(new URL("manifest.json", root), "utf8"));
  for (const key of ["permissions", "optional_permissions", "host_permissions", "optional_host_permissions", "background", "content_scripts"]) {
    assert.equal(manifest[key], undefined, key);
  }
  const html = readFileSync(new URL("index.html", root), "utf8");
  assert.doesNotMatch(html, /headers\.js|headers\.css|integrations\/lintel/);
  const tools = [...html.matchAll(/src="js\/tools\/([^".]+)\.js"/g)].map((match) => match[1]);
  assert.deepEqual(tools, ["markdown", "json", "csv", "regex", "url", "base64", "protobuf", "uuid", "time", "diff"]);
  for (const match of html.matchAll(/\b(?:src|href)="([^"]+)"/g)) {
    assert.ok(existsSync(new URL(match[1], root)), match[1]);
  }
});

test("a previously selected Headers tab falls back to Markdown", () => {
  const tabs = [];
  const tools = [];
  let ready;
  let saved = "headers";
  const context = {
    window: {},
    localStorage: { getItem: () => saved, setItem: (_key, value) => { saved = value; } },
    document: {
      addEventListener: (_name, handler) => { ready = handler; },
      querySelector: (selector) => ({ appendChild: (element) => (selector === ".tabs" ? tabs : tools).push(element) }),
      querySelectorAll: (selector) => selector === ".tab" ? tabs : tools,
      createElement: () => ({ dataset: {}, style: {}, classList: { toggle() {} }, addEventListener() {} }),
    },
  };
  runInNewContext(readFileSync(new URL("js/app.js", root), "utf8"), context);
  for (const name of ["markdown", "json", "csv", "regex", "url", "base64", "protobuf", "uuid", "time", "diff"]) {
    context.window.registerTool(name, { template: "" });
  }
  ready();
  assert.equal(tabs.length, 10);
  assert.ok(tabs.every((tab) => tab.dataset.tool !== "headers"));
  assert.equal(tools.find((tool) => tool.id === "tool-markdown").style.display, "block");
  assert.equal(saved, "markdown");
});

function loadCsvCore() {
  const context = { window: { registerTool() {} }, Intl };
  runInNewContext(readFileSync(new URL("js/tools/csv.js", root), "utf8"), context);
  const core = context.window.CsvCore;
  const plain = (value) => JSON.parse(JSON.stringify(value));
  return { ...core, parse: (...args) => plain(core.parse(...args)) };
}

test("CSV parser handles quotes, embedded line breaks, CRLF and BOM", () => {
  const { parse } = loadCsvCore();
  const { rows, meta } = parse('﻿name,note\r\n"Doe, J","said ""hi""\r\nthen left"\r\nx,\r\n');
  assert.deepEqual(rows, [["name", "note"], ["Doe, J", 'said "hi"\r\nthen left'], ["x", ""]]);
  assert.deepEqual(meta, { bom: true, eol: "\r\n", trailingNewline: true, delimiter: "," });
  assert.deepEqual(parse("a,b\n1").rows, [["a", "b"], ["1"]]);
  assert.deepEqual(parse("").rows, []);
});

test("CSV delimiter detection prefers the delimiter present on every line", () => {
  const { detectDelimiter } = loadCsvCore();
  assert.equal(detectDelimiter("a\tb\tc\n1\t2,5\t3\n"), "\t");
  assert.equal(detectDelimiter('a;b\n"x;y";2\n'), ";");
  assert.equal(detectDelimiter("a,b;c\n1,2\n"), ",");
  assert.equal(detectDelimiter("single\ncolumn\n"), ",");
});

test("CSV serializer round-trips and quotes only when needed", () => {
  const { parse, serialize } = loadCsvCore();
  for (const text of ['﻿a,b\r\n"1,2","q""t"\r\n', 'a\tb\n"x\ny"\tz', "a;b\n1;2\n"]) {
    const { rows, meta } = parse(text);
    assert.equal(serialize(rows, meta), text);
  }
  assert.equal(serialize([["a b", "c|d"]], { delimiter: "|" }), 'a b|"c|d"');
});

test("CSV sort compares numbers numerically and puts blanks last", () => {
  const { compareCells } = loadCsvCore();
  const sorted = ["10", "", "9", "b", "A", "2.5"].sort(compareCells);
  assert.deepEqual(sorted, ["2.5", "9", "10", "A", "b", ""]);
  assert.ok(compareCells("file2", "file10") < 0);
});
