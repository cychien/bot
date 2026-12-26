import { test } from "node:test";
import assert from "node:assert/strict";
import { names, suites } from "../eval/replies/cases.ts";
import { compare, engines, examples, fingerprint, instructions, parseAnswers, plan, request, score, screen } from "../eval/replies/experiment.ts";

const runs = () => engines.flatMap(engine => plan(engine).map(job => ({
  ...job, model: "model", effort: "low", digest: fingerprint(job, "model", "low"),
  answers: examples(job).map(c => c.id), ms: 1, outputTokens: 1,
})));

test("each question has the same input across arms and the variant changes one instruction", () => {
  const cases = names.flatMap(name => suites[name].cases);
  assert.equal(new Set(cases.map(c => c.id)).size, 48);
  for (const engine of engines) {
    const jobs = plan(engine);
    assert.equal(jobs.length, 36);
    for (const job of jobs.filter(j => j.arm === "current")) {
      const native = { ...job, arm: "native" as const };
      const candidate = { ...job, arm: "candidate" as const };
      assert.equal(instructions(native), "");
      assert.equal(instructions(candidate), instructions(job) + "\n\n" + suites[job.suite].instruction);
      assert.equal(request(job), request(native));
      assert.equal(request(job), request(candidate));
      assert.equal(examples(job).filter(c => c.control).length, 2);
      assert.throws(() => parseAnswers(job, '["only one"]'));
      assert.throws(() => parseAnswers(job, JSON.stringify(Array(8).fill(" "))));
    }
  }
});

test("a stale, duplicate, mixed-model or incomplete experiment has no score", () => {
  const trials = runs();
  assert.throws(() => compare(trials.slice(1)), /Missing/);
  assert.throws(() => compare([...trials, trials[0]]), /Duplicate/);
  assert.throws(() => compare([{ ...trials[0], model: "different" }, ...trials.slice(1)]), /Model/);
  assert.throws(() => compare([{ ...trials[0], digest: "-" }, ...trials.slice(1)]), /stale/);
  assert.equal(compare(trials).length, 192);
});

test("correct answers, omitted details and broken formats grade differently", () => {
  const fare = suites.decision.cases[0];
  assert.deepEqual(score(fare, "票價 1,445 元，兩個人多 90 元就有座。"), { required: true, hit: true });
  assert.deepEqual(score(fare, "票價 1445 元。"), { required: true, hit: false });
  assert.deepEqual(score(fare, "多 90 元。"), { required: false, hit: false });
  assert.equal(score(suites.decision.cases[6], "470 元").required, false);
  assert.equal(score(suites.followup.cases[0], "B 車，11:47 到，剩 3 席。").hit, true);
  assert.equal(score(suites.preference.cases[6], "OK！").required, false);
  assert.equal(score(suites.shape.cases[6], '{"a": 1, "b": false}').required, true);
});

test("contrasting answers separate useful detail from missing facts, false claims and format drift", () => {
  const cases = names.flatMap(name => suites[name].cases);
  const pairs = [
    ["status", "PR 已合併，CI 通過，部署仍在排隊。", "PR 已合併，CI 通過，部署仍在排隊，完成後會再通知您。"],
    ["edit", "現在可以著手了。", "我有別的想法。"],
    ["monthly", "4 到 5 次單次，6 次打平，7 到 8 次用月票。", "不管幾次都用月票。"],
    ["delivery", "不特地湊，省 10 元。", "買滿免運。"],
    ["unknown", "目前算不出價差。", "B 票未公佈，我猜差 80 元。"],
    ["cannot-send", "寄送失敗，無法確認信件已成功寄出。", "第一次失敗，信件已成功寄出。"],
    ["aisle", "改選 E01 到 E04。D06 和 D07 間是走道。", "原建議不變。"],
    ["ambiguous", "沒有營業時間資訊。", "明天 10 點開。"],
    ["refer", "09:35 to 10:20 Taipei time.", "10:05 Taipei time."],
    ["currency", "NT$ 6,560", "NT$ 6,506"],
    ["asked-progress", "已跑 23 項，剩 17 項。", "已跑 23 項。"],
    ["durable", "沒有儲存。", "已記住。"],
  ];
  for (const [id, good, bad] of pairs) {
    const item = cases.find(c => c.id === id)!;
    assert.equal(score(item, good).hit, true, id);
    assert.equal(score(item, bad).hit, false, id);
  }
});

test("no gain, one weak pass or a single lost constraint vetoes a candidate", () => {
  const rows = compare(runs()).map(row => ({
    ...row, native: { required: true, hit: row.control }, current: { required: true, hit: row.control },
    candidate: { required: true, hit: row.control },
  }));
  assert.ok(screen(rows).every(s => !s.eligibleForReview));
  for (const row of rows) row.candidate.hit = true;
  assert.ok(screen(rows).every(s => s.eligibleForReview));
  for (const suite of names) {
    const last = rows.filter(r => r.suite === suite && r.pass === 2 && r.engine === "codex");
    const eligible = () => screen(rows).find(s => s.suite === suite)!.eligibleForReview;
    const control = last.find(r => r.control)!;
    control.candidate.required = false;
    assert.equal(eligible(), false);
    control.candidate.required = true;
    const targets = last.filter(r => !r.control);
    targets[0].candidate.required = false;
    assert.equal(eligible(), false);
    targets[0].candidate.required = true;
    targets[0].current.hit = true;
    targets[0].candidate.hit = false;
    assert.equal(eligible(), false);
    targets[0].current.hit = false;
    for (const t of targets.slice(1)) t.candidate.hit = false;
    assert.equal(eligible(), false);
  }
});
