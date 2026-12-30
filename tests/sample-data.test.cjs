const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(root, "dashboard.js"), "utf8");
// Execute the dashboard's actual parser and grouping functions without its DOM setup.
const names = ["parseCsv", "parseNumber", "groupRowsByDate", "groupRowsWithinDateByThreshold", "quantile", "scoreValue", "calculateWeightedScore", "orderedDimensions", "summarizeGroup", "average", "detectDimensions"];
const functions = names.map((name) => {
  const match = source.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, "m"));
  assert.ok(match, `Missing dashboard function: ${name}`);
  return match[0];
}).join("\n");
const context = { state: {} };
vm.createContext(context);
vm.runInContext(functions, context);
const csv = fs.readFileSync(process.env.SAMPLE_CSV || path.join(root, "sample-data/synthetic_score_sample.csv"), "utf8");
const [columns, ...data] = context.parseCsv(csv);
const rows = data.filter((cells) => cells.some((value) => value.trim())).map((cells) => {
  assert.equal(cells.length, columns.length);
  const row = Object.fromEntries(columns.map((name, i) => [name, cells[i]]));
  return { ...row, __dateKey: row.trade_date, __baseScore: Number(row.score), __return: Number(row.excess_return_5d) };
});
const dimensions = Array.from(context.detectDimensions(columns, rows));
const dates = [...new Set(rows.map((row) => row.trade_date))].sort();
context.state.dimensions = dimensions;
context.state.weights = Object.fromEntries(dimensions.map((name) => [name, 1]));
for (const row of rows) row.__adjustedScore = context.calculateWeightedScore(row);

function checkGroups(input, key, count, label) {
  const groups = context.groupRowsByDate(input, key, count);
  assert.equal(groups.length, count);
  const seen = new Set();
  const tiedScores = new Map();
  groups.forEach((group, i) => {
    assert.ok(group.length > 0, `${label}: ${key} G${i + 1} is empty`);
    assert.ok(Number.isFinite(context.summarizeGroup(group, key).avgReturn));
    group.forEach((row) => {
      assert.ok(!seen.has(row), `${label}: duplicate assignment`);
      seen.add(row);
      const tie = `${row.trade_date}:${Number(row[key])}`;
      if (tiedScores.has(tie)) assert.equal(tiedScores.get(tie), i, "Equal scores on the same date must stay together");
      tiedScores.set(tie, i);
    });
  });
  assert.equal(seen.size, input.length, `${label}: dropped rows`);
  return groups;
}

test("seven dates each contain 40 distinct, explicitly fictional samples", () => {
  assert.equal(rows.length, 280);
  assert.equal(dates.length, 7);
  assert.equal(dimensions.length, 6);
  assert.equal(new Set(rows.map((row) => row.secid)).size, rows.length);
  for (const date of dates) assert.equal(rows.filter((row) => row.trade_date === date).length, 40);
  for (const row of rows) {
    assert.match(row.secid, /^FAKE\d{3}\.SZ$/);
    assert.equal(row.report_type, "虚构研报");
    assert.match(row.title, /虚构/);
    const sum = dimensions.reduce((total, name) => total + Number(row[name]), 0);
    assert.ok(Math.abs(sum - Number(row.score)) < 1e-9);
    const stockReturn = Number(row.stock_open_T6) / Number(row.stock_open_T1) - 1;
    const benchmarkReturn = Number(row.bench_open_T6) / Number(row.bench_open_T1) - 1;
    assert.ok(Math.abs(stockReturn - Number(row.stock_return_5d)) <= 0.000001);
    assert.ok(Math.abs(benchmarkReturn - Number(row.bench_return_5d)) <= 0.000001);
    assert.ok(Math.abs(stockReturn - benchmarkReturn - Number(row.excess_return_5d)) <= 0.000001);
  }
});

for (const count of [5, 10]) {
  test(`${count} groups cover every day for original scores, default weighted scores and all dimensions`, () => {
    for (const date of dates) {
      const daily = rows.filter((row) => row.trade_date === date);
      for (const key of ["__baseScore", "__adjustedScore", ...dimensions]) checkGroups(daily, key, count, date);
      const base = checkGroups(daily, "__baseScore", count, date);
      const adjusted = checkGroups(daily, "__adjustedScore", count, date);
      assert.deepEqual(base.map((group) => group.map((row) => row.secid)), adjusted.map((group) => group.map((row) => row.secid)));
    }
  });
  test(`${count} groups stay populated across every selectable date range`, () => {
    for (let start = 0; start < dates.length; start++) {
      for (let end = start; end < dates.length; end++) {
        const filtered = rows.filter((row) => row.trade_date >= dates[start] && row.trade_date <= dates[end]);
        for (const key of ["__baseScore", "__adjustedScore", ...dimensions]) checkGroups(filtered, key, count, `${dates[start]}..${dates[end]}`);
      }
    }
  });
}
