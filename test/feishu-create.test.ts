// 新建记录的载荷：外层键必须是 create_records（批量更新才是 update_records），下拉列必须是数组

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildColumnUpdatePayload, buildCreatePayload, createWishes, updateColumns } from "../src/channels/feishu/push.ts";
import type { Wish } from "../src/types.ts";

function wish(patch: Partial<Wish>): Wish {
  return {
    id: "WW-TEST0001",
    title: "成本表加一列",
    state: "已排期",
    requesterKind: "人类",
    priority: "普通",
    tags: [],
    submitVia: "Agent直写",
    createdAt: "2026-11-24 15:30",
    updatedAt: "2026-11-24 15:30",
    ...patch,
  };
}

test("buildCreatePayload：外层键 create_records，单选列包成数组，需求ID 就是派生 id", () => {
  const payload = JSON.parse(buildCreatePayload([wish({})]));
  assert.deepEqual(Object.keys(payload), ["create_records"]);
  const records = payload.create_records;
  assert.equal(records.length, 1);
  const first = records[0];
  assert.equal(first["需求ID"], "WW-TEST0001");
  assert.equal(first["需求标题"], "成本表加一列");
  assert.deepEqual(first["状态"], ["已排期"]);
  assert.deepEqual(first["优先级"], ["普通"]);
  assert.deepEqual(first["提交方式"], ["Agent直写"]);
  assert.deepEqual(first["标签"], []);
});

test("createWishes：空数组不发请求，超过 200 条直接拒绝（不静默截断）", () => {
  const ctx = { bin: "lark-cli", home: "", workdir: "" };
  assert.deepEqual(createWishes(ctx, "b", "t", [], false), { ok: true, dryRun: false, records: 0 });
  const many: Wish[] = [];
  for (let i = 0; i < 201; i++) many.push(wish({ id: "WW-" + String(i) }));
  const over = createWishes(ctx, "b", "t", many, false);
  assert.equal(over.ok, false);
  assert.equal(over.records, 0);
});
test("buildColumnUpdatePayload：只写要改的列，单选列包成数组，其他列一个都不带", () => {
  const payload = JSON.parse(buildColumnUpdatePayload("rec1", { 状态: "进行中", "Agent 回复": "已开工" }));
  assert.deepEqual(Object.keys(payload), ["update_records"]);
  const record = payload.update_records.rec1;
  assert.deepEqual(record["状态"], ["进行中"]);
  assert.equal(record["Agent 回复"], "已开工");
  assert.equal("需求标题" in record, false);
  assert.equal("说明" in record, false);
});

test("updateColumns：一列都不给直接拒绝，不发请求", () => {
  const ctx = { bin: "lark-cli", home: "", workdir: "" };
  const result = updateColumns(ctx, "b", "t", "rec1", {}, false);
  assert.equal(result.ok, false);
  assert.equal(result.records, 0);
});
