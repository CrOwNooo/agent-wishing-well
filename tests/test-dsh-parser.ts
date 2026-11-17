import { parseHeadlessEvents, extractDeliverables } from "../adapters/dsh/executor.ts";

// 真实捕获的 dsh headless --json 输出（凭据缺失的失败运行）
const real = [
  '{"type":"session","sessionId":"session-5334"}',
  '{"type":"status","phase":"turn_end","reason":{"kind":"error","error":{"message":"no API key","code":"MISSING_CREDENTIAL"}}}',
  '{"type":"final","text":""}',
].join("\n");

const p = parseHeadlessEvents(real);
console.log("sessionId:", p.sessionId);
console.log("errorCode:", p.errorCode, "| msg:", p.errorMessage);
console.log("finalText length:", p.finalText.length);
console.assert(p.errorCode === "MISSING_CREDENTIAL", "应解析出错误码");

console.log("--- deliverable extraction ---");
console.log("prose only ->", extractDeliverables("just prose"));

const good = "done\n```json\n{\"success\":true,\"deliverables\":[{\"type\":\"text\",\"payload\":\"hello\"}]}\n```";
const d = extractDeliverables(good);
console.log("parsed ->", JSON.stringify(d));
console.assert(d !== null && d.success === true && d.deliverables.length === 1, "应解析出一条交付物");

console.log("malformed ->", extractDeliverables("```json\n{not json}\n```"));

// 退出码 0 但无交付物：R23 的核心防线
const empty = parseHeadlessEvents('{"type":"session","sessionId":"s1"}\n{"type":"final","text":"I did it!"}');
console.log("exit-0-but-no-deliverables -> errorCode:", empty.errorCode, "| extract:", extractDeliverables(empty.finalText));
console.assert(empty.errorCode === null && extractDeliverables(empty.finalText) === null, "必须识别为不可验收");

console.log("ALL ASSERTIONS PASSED");
