// 任务分类：按**可验证性**分，不按业务主题分。
//
// 主题只决定「改哪一段知识」，可验证性决定「能不能自动改」——后者才是安全边界。
// 分类落在表格现有的「标签」列上（k:a/k:b/k:c/k:d），不新增列：
// 20 列的字段 id 都是实测过的，加一列的成本远高于用一个已有的多选列。

export type TaskClass = "a" | "b" | "c" | "d";

export const CLASS_TAGS: Record<TaskClass, string> = { a: "k:a", b: "k:b", c: "k:c", d: "k:d" };

export const CLASS_LABELS: Record<TaskClass, string> = {
  a: "数值/口径（可回源对账）",
  b: "交付物/视觉（靠人验收）",
  c: "操作/流程（可机械校验）",
  d: "判断/咨询（只观察）",
};

// 标签里没有 k: 时返回 undefined：未分类的任务一律按最保守的档位处理，
// 不猜、不默认成「可以自动改」。
export function classOf(tags: string[]): TaskClass | undefined {
  for (const tag of tags) {
    const trimmed = tag.trim();
    for (const key of ["a", "b", "c", "d"] as TaskClass[]) {
      if (trimmed === CLASS_TAGS[key]) return key;
    }
  }
  return undefined;
}

// auto = 可以自动改（有可回源的强信号）；append-only = 只能往清单里追加，不许重写；
// observe = 只记录，永不自动改。
export type MutationAuthority = "auto" | "append-only" | "observe";

export function authorityOf(taskClass: TaskClass | undefined): MutationAuthority {
  if (taskClass === "a" || taskClass === "c") return "auto";
  if (taskClass === "b") return "append-only";
  return "observe";
}

export function classTagOf(taskClass: TaskClass): string {
  return CLASS_TAGS[taskClass];
}
