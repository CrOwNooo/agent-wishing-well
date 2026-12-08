// 「这条消息是不是我们发的」—— 全项目唯一的判据，只此一处实现。
//
// 为什么必须集中：这个判断先后被写过三遍，每次都只补出事的那条路径，于是同一个 bug 修了三次还在：
//   2026-12-01（310bc95）补「谁在说话」—— chatMode/chatPeerOpenId/senderIsOwner，没碰引用消息的身份；
//   2026-12-02（4df77bd）补「交付是谁发的」—— isOurMessage + selfAppId，只改了 delivered.ts，
//                        watch.ts 里 selfAppId 出现次数为 0，collect 的引用路径继续裸奔；
//   2026-12-08（b627733）补「被引用那条是谁发的」—— isOurQuote，又是新的一份实现。
// 三份实现各自漂移，所以这次合并成 isOurSender()：调用方只交事实，规则只有一套。
//
// 第二个根因：我们发消息有两种身份。
//   --as bot  → sender_type=app，sender_id 是 app id（cli_…），能靠 selfAppId 精确比对；
//   --as user → sender_type=user，sender_id 是 **owner 本人 open_id**，与 owner 亲手打的字**完全无法区分**
//              （实测 2026-12-08：飞书消息字段里没有任何一项标记「这条是应用代发的」）。
// 而现实里回执、验收通知、交付文件全走 --as user（bot 身份发单聊会报 230013），
// 只认 app 身份就会把**我们自己发的交付判成「不是我们的」**—— 漏判，活会重复干。
//
// 所以：--as user 发出去的消息一律登记进**发件台账**（<dataDir>/outbound.jsonl，见 log.ts），
// 「是不是我们发的」从「看正文猜」变成「查表」。台账由 wishing-well send 写入，发送即登记。
//
// 本文件刻意不含任何 fs 操作：判断是纯函数，台账由调用方读好传进来。
// 这样测试不需要造目录，判断结果只取决于入参。

// 我们自己发出的系统通知/回执的固定话术。**只用于台账还没有记录的历史消息兜底**：
// 台账命中是硬证据，话术匹配是软的（owner 自己也可能打出 "WW-XXXX"），所以排在台账之后。
// 文件类交付（<file key="…"/>）正文里一条话术都没有 —— 那类只能靠台账认，这正是要建台账的原因。
export const SELF_BOILERPLATE_PATTERNS: RegExp[] = [
  /WW-[0-9A-F]{8}/, // 需求 id：回执/收口/验收通知必然带
  // 不锚定行首：引用正文是「说话人：正文」，正文前面永远挂着名字
  /【许愿池】/,
  /已收到[，,]?\s*已排期/,
  /已入池排期/,
];

// 判断「是不是我们发的」需要的身份配置。留空的语义在下面逐条说明。
export interface OurIdentity {
  selfAppId: string; // 我们的应用 id（cli_…）；空 = 旧配置，按旧行为放行任意 app
  selfOpenId: string; // owner 本人 open_id；空 = 不知道 owner 是谁，user 身份只能靠台账认
}

// 「什么都不知道」的身份：两条判据都失效，只剩台账能证明「是我们发的」。
// 用它而不是让调用方传空串，是为了让「没配身份」这件事在代码里显式可见。
export const NO_IDENTITY: OurIdentity = { selfAppId: "", selfOpenId: "" };

// 待判断的一条消息事实。三处调用方（候选过滤 / 引用核对 / 交付核对）各自拼得出来。
export interface SenderFacts {
  messageId: string; // om_…：台账查表键。取不到就传空串（退化成话术兜底）
  senderId: string;
  senderType: string; // "app" / "user" / "bot" / ""
  text: string; // 正文；user 身份兜底时用来匹配话术
}

// 「这条是不是我们发的」—— 全项目唯一判据。判定顺序即证据强度，从硬到软：
//   ① 台账里有这个 message_id              → 是（发送时登记的，硬证据；文件类交付只可能靠它）
//   ② sender_type=app 且 id 对 selfAppId    → 是（我们的卡片/播报）；selfAppId 空时按旧行为放行任意 app
//   ③ sender_type=user 且 id 是 owner 且正文带我们的固定话术 → 是（台账之前的历史消息兜底）
//   ④ 其余（同事、别的应用、bot、取不到）   → 否
// ① 排在 ② 之前不影响结果，但让「我们自己发的」永远不被 selfAppId 配错拖累。
export function isOurSender(facts: SenderFacts, ident: OurIdentity, outbound: Set<string>): boolean {
  if (facts.messageId !== "" && outbound.has(facts.messageId)) return true;
  if (facts.senderType === "app") {
    if (ident.selfAppId === "") return true; // 旧配置没写 selfAppId：保持旧行为，不静默变成「永不命中」
    return facts.senderId === ident.selfAppId;
  }
  if (ident.selfOpenId !== "" && facts.senderId === ident.selfOpenId) {
    for (const pattern of SELF_BOILERPLATE_PATTERNS) {
      if (pattern.test(facts.text)) return true;
    }
  }
  return false;
}
