# 资讯日更流水线（OPT-124 + 闸门收口）

给「每天写一篇资讯」的执行方（人或定时任务 agent）用的三条命令。确定性的步骤（取数、有效供给对齐、对账、数字/事实/编辑核对、两阶段发布、前台全项验收与失败自动回退）都在这里，执行方只负责选题、数据分析和写稿。

| 步骤 | 命令 | 需要什么 |
| --- | --- | --- |
| 取数 + 对账 + 快照 | `pnpm news:data --out=<目录> --archive=<快照目录>` | 专用后台账号（只读，约 2–4 分钟） |
| 发布前检查 | `pnpm news:check --slug=<slug> --numbers=<numbers.json> --require-facts` | 文章关联了楼盘时要专用后台账号（只读） |
| 两阶段安全发布 | `pnpm news:publish --slug=<slug> --numbers=<numbers.json> --require-facts [--status=draft\|published]` | 专用后台账号 |

专用后台账号 = 环境变量 `SBH_BOT_EMAIL` / `SBH_BOT_PASSWORD`。OPT-130 起房源、楼盘接口不对匿名开放，取数和查楼盘都要先登录。

本机 node 有时会被以 x64 拉起、报缺 `darwin-x64` 绑定，命令前加 `arch -arm64`。

## 一篇文章怎么走

1. **取数**：`news:data` 拉在租房源，并优先与 `GET /api/public/effective-supply` 的权威有效供给 ID 集求交（自动排除商户服务城市不匹配、生效举报暂停等 REST 条件表达不了的房源，并把剔除 ID 记入 `reconcile.json`；接口未部署时自动回退 REST 模式），再算全市 / 行政区 / 商圈的分位数，并与前台列表页和落地页逐项对账。**对不上退出码 1，这批数字不能用**。`--archive` 每天存一份快照，月报做环比靠它。
2. **分析**：针对选题写分析脚本，读 `<out>/listings.json` 等原始数据，产出本篇的 `numbers.json`。文章要用的派生数（百分比、差值、月租估算、几个区合计）都在脚本里算好写进去，正文里不心算；并在 `facts` 字段写入 `nodeDistricts` 与 `segments` 供事实核对。
3. **写稿**：`content/articles/<slug>.md` + `content/articles/covers/<slug>.jpg`，基础格式与规则见 `scripts/lib/article-content.ts`，日更扩展规则（字数上限 1800、seoTitle 含城市名、行政区归属逐句核对、站内链接前缀、末尾声明三要素）见 `scripts/lib/news-facts.ts`。关联商圈 / 楼盘写在 frontmatter：

   ```
   relatedDistricts: lujiazui, pudong
   relatedBuildings: qian-tan-zhong-xin-248
   ```

4. **检查**：`news:check` 跑内容规则、封面规格、日更编辑与链接红线、数字核对、行政区归属与区段成员事实核对、关联是否存在、站内链接是否 200。有问题退出码 1。
5. **两阶段发布**：`news:publish` 先把第 4 步全部重跑一遍，不通过不发；然后登录并校验 `/api/users/me` → 上传封面（`usage=article`，防打水印）→ **先以 `draft` 创建并读回核验** → 若目标为 `published` 再仅 `PATCH { status: 'published', publishedAt }`（遇到会话失效自动重登重试一次）→ 验收详情页 / 封面 / `/news` 列表 / 关联落地页 / API 读回。**任一验收项失败自动 `PATCH` 回 `draft` 止损**。**只新建不覆盖**，同 slug 已存在（含回收站）直接停下。`--dry-run` 只做检查和只读准备（同样要登录）。

已经在库里的文章要改，走后台；要从 Markdown 整篇覆盖，用有数据库权限的 `scripts/import-articles.ts --execute --only=<slug>`（不带 `--only` 会动到目录里所有文章）。

## numbers.json

```json
{
  "asOf": "2026-12-15T10:00:00.000Z",
  "numbers": [
    { "key": "huangpu.median", "value": 5.36, "basis": "黄浦区 元/㎡/天 挂牌价中位数", "sample": 6770 },
    { "key": "estimate.area", "value": 100, "basis": "月租估算假设面积" }
  ],
  "facts": {
    "nodeDistricts": {
      "打浦桥": "黄浦区",
      "浦江镇": "闵行区",
      "世博滨江": "浦东新区"
    },
    "segments": {
      "黄浦六板块": ["打浦桥", "老西门", "淮海中路", "人民广场", "外滩", "新天地"]
    }
  }
}
```

- `asOf` 是取数时刻，默认超过 36 小时就不让过（`--max-age-hours` 可调）。
- 每个数一条，`basis` 写口径；筛选参数、估算假设（100㎡、30 天）也要列，它们同样会出现在正文里。
- `facts.nodeDistricts` 与 `facts.segments` 由 `news:check` / `news:publish` 自动逐句校验行政区归属与区段成员完整性（加 `--require-facts` 强制必填）。
- 数字匹配规则见 `scripts/lib/news-numbers.ts`。

## 专用账号

后台「角色」新建一个只有「资讯中心」「素材库」两个菜单权限的角色，再建一个只挂这个角色的账号。凭据只放在执行环境的环境变量（`SBH_BOT_EMAIL` / `SBH_BOT_PASSWORD`）里，不要写进仓库或任何 `.env` 文件，也不要落盘 token 文件。这条链路**不需要、也不应该**拿生产库连接串、`PAYLOAD_SECRET`、COS 密钥。
