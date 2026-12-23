import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { classifyUserAgent } from '@/lib/bot-guard/user-agent'
import { NEXT_AUTOLOADED_ENV_FILES } from '@/lib/runtime/local-production-env-guard'

const here = fileURLToPath(new URL('.', import.meta.url))
const appRoot = resolve(here, '..')
const repositoryRoot = resolve(appRoot, '..')

const workflow = () =>
  readFileSync(resolve(repositoryRoot, '.github/workflows/deploy.yml'), 'utf8')

/** 取某个 step 从 `- name:` 到下一个 `- name:` 之间的正文 */
function stepBlock(yaml: string, nameFragment: string): string {
  const lines = yaml.split('\n')
  const start = lines.findIndex((l) => l.includes('- name:') && l.includes(nameFragment))
  expect(start, `未找到步骤：${nameFragment}`).toBeGreaterThan(-1)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => l.includes('- name:'))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n')
}

describe('production build database boundary', () => {
  it('keeps the Payload-backed frontend shell out of database-less prerendering', () => {
    const frontendLayout = readFileSync(
      resolve(appRoot, 'src/app/(frontend)/layout.tsx'),
      'utf8',
    )

    expect(frontendLayout).toContain("export const dynamic = 'force-dynamic'")
  })
})

describe('生产部署配置', () => {
  it('Git Archive 排除验证产物与测试目录', () => {
    const attributes = readFileSync(resolve(appRoot, '.gitattributes'), 'utf8')

    expect(attributes).toMatch(/^artifacts\/ export-ignore$/m)
    expect(attributes).toMatch(/^tests\/ export-ignore$/m)
  })

  it('瘦身规则不误伤构建与容器运行必需的文件', () => {
    // 读 git 实际解析出的属性，而不是对 .gitattributes 做正则：`scripts/**` 加
    // `-export-ignore` 例外这类组合，只有 git 自己算得准。
    const exportIgnore = (paths: string[]) =>
      new Map(
        execFileSync('git', ['check-attr', 'export-ignore', '--', ...paths], {
          cwd: appRoot,
          encoding: 'utf8',
        })
          .trim()
          .split('\n')
          .map((line) => {
            const [path, , value] = line.split(': ')
            return [path, value] as const
          }),
      )

    const required = [
      'Dockerfile',
      'package.json',
      'pnpm-lock.yaml',
      'patches/payload@3.86.0.patch',
      'next.config.ts',
      'tsconfig.json',
      'src/payload.config.ts',
      'src/migrations/index.ts',
      'src/assets/hero-poster.jpg',
      // 容器 CMD 第一步：scripts/ 整体排除，唯独它必须留在包里。
      'scripts/migrate-locked.ts',
      // 名字像测试夹具，实际被 sync-builtin-roles 与两条迁移在运行时 import。
      'src/test/factory/roles.ts',
    ]
    for (const [path, value] of exportIgnore(required)) {
      expect(value, `${path} 不能被 export-ignore`).not.toBe('set')
    }

    const slimmed = [
      'scripts/seed.ts',
      'seed/geography/shanghai.json',
      'content/articles/how-office-rent-is-calculated-shanghai.md',
      'content/articles/covers/how-office-rent-is-calculated-shanghai.jpg',
      'src/app/(frontend)/dev-story/page.tsx',
      '.agent/core.md',
      'CLAUDE.md',
    ]
    for (const [path, value] of exportIgnore(slimmed)) {
      expect(value, `${path} 应被 export-ignore`).toBe('set')
    }
  })

  it('本地发布脚本在 pipefail 下完整读取归档清单', () => {
    const script = readFileSync(resolve(repositoryRoot, 'scripts/cloudrun-release.sh'), 'utf8')

    expect(script).toContain('unzip -Z1 "$archive"')
    expect(script).toContain('grep -Fx "Dockerfile" >/dev/null')
    expect(script).not.toContain('grep -q " Dockerfile$"')
  })

  it('本地发布脚本等待流量实际收敛后再继续', () => {
    const script = readFileSync(resolve(repositoryRoot, 'scripts/cloudrun-release.sh'), 'utf8')

    expect(script).toContain('wait_traffic "$expected"')
    expect(script).toContain('wait_traffic "100"')
    expect(script).toContain('流量在 60 秒内未收敛')
  })

  it('本地发布脚本的上传与 deploy.yml 同一套：不带 --fail，时长上限由 COS_PUT_CAP 推出', () => {
    // 与 deploy.yml「上传代码包并提交灰度版本」步骤同源：COS 对单次 PUT 有 200s 时长上限，
    // 超过回 400 UserNetworkTooSlow（2026-09-12 限速复现，证据在 artifacts/verification/ci-upload/）。
    // 本地网络通常几秒传完，但一旦慢下来，`--fail` 同样会把 COS 的 XML 错误体吞成
    // `curl: (22) 400`，又得从头猜病根。
    const script = readFileSync(resolve(repositoryRoot, 'scripts/cloudrun-release.sh'), 'utf8')
    const fnStart = script.indexOf('upload_package() {')
    expect(fnStart, '找不到 upload_package()').toBeGreaterThan(-1)
    const fn = script.slice(fnStart, script.indexOf('\n}', fnStart))
    // 只看 curl 调用本身（从 `curl --http1.1` 到 `'$upload_url'`），注释里的提及不算
    const callStart = fn.indexOf('curl --http1.1')
    expect(callStart, 'upload_package 里找不到 curl --http1.1 调用').toBeGreaterThan(-1)
    const callEnd = fn.indexOf("'$upload_url'", callStart)
    expect(callEnd, "curl 调用没有以 '$upload_url' 收尾").toBeGreaterThan(callStart)
    const call = fn.slice(callStart, callEnd)

    // 1. 不吞错误体：不带 --fail，响应体落盘、状态码走 --write-out 自判、失败时 cat 出来
    expect(call).not.toContain('--fail')
    expect(call).toMatch(/--output\s+\S*\$upload_resp/)
    expect(call).toMatch(/--write-out\s+\S*%\{http_code\}/)
    expect(fn).toContain('[ "$http_code" = "200" ]')
    expect(fn).toContain('cat "$upload_resp"')

    // 2. --max-time 与 --speed-limit 都由 COS 上限推出，不写死
    expect(script).toContain('COS_PUT_CAP=200')
    expect(fn).toContain('need_bps=$(( archive_bytes / COS_PUT_CAP + 1 ))')
    expect(call).toContain('--max-time $(( COS_PUT_CAP + 10 ))')
    expect(call).toContain('--speed-limit "$need_bps"')
    expect(call).toContain('--speed-time 30')
    expect(call).not.toContain('--max-time 300')

    // 3. 重试不能靠 curl --retry：不带 --fail 时 400 是 exit 0，--retry 根本不会重试；
    //    而且它复用同一条连接。改成循环，每次重新拉预签名 URL（换新连接）。
    expect(call).not.toContain('--retry')
    expect(fn).toContain('for attempt in 1 2 3 4 5; do')
    expect(fn.slice(fn.indexOf('for attempt in'))).toContain('DescribeCloudBaseBuildService')
    expect(fn).toContain('UserNetworkTooSlow')
  })

  it('生产构建的三个阶段统一使用 ECR Public 上的 Docker 官方 Node 22 slim', () => {
    const dockerfile = readFileSync(resolve(appRoot, 'Dockerfile'), 'utf8')
    const stages = [...dockerfile.matchAll(/^FROM (\S+) AS (deps|builder|runner)$/gm)]
      .map(([, image, stage]) => [stage, image])

    expect(stages).toEqual([
      ['deps', 'public.ecr.aws/docker/library/node:22-slim'],
      ['builder', 'public.ecr.aws/docker/library/node:22-slim'],
      ['runner', 'public.ecr.aws/docker/library/node:22-slim'],
    ])
  })

  it('Docker builder 始终提供可复制的 public 目录', () => {
    const dockerfile = readFileSync(resolve(appRoot, 'Dockerfile'), 'utf8')
    const ensurePublic = dockerfile.indexOf('RUN mkdir -p public')
    const build = dockerfile.indexOf('pnpm generate:types')
    const copyPublic = dockerfile.indexOf('COPY --from=builder /app/public ./public')

    expect(ensurePublic).toBeGreaterThanOrEqual(0)
    expect(ensurePublic).toBeLessThan(build)
    expect(ensurePublic).toBeLessThan(copyPublic)
  })

  it('.dockerignore 排除全部本地 env 文件，镜像里不能出现它们', () => {
    // 「容器里没有 Next 会自动加载的 env 文件」是 src/lib/runtime/local-production-env-guard.ts
    // 区分本机与线上的依据，镜像里多一个就会被当成开发机、线上拒绝启动（顺带把凭据打进了镜像）。
    // CI 与 cloudrun-release.sh 都用 git archive 取包，碰不到这些未跟踪文件；但直接在工作树里
    // `tcb cloudrun deploy` 会把整个目录打进 ZIP，这时只剩 .dockerignore 一道闸——
    // 它以前只排除 .env / .env.local，漏了 .env.production*。
    const lines = readFileSync(resolve(appRoot, '.dockerignore'), 'utf8')
      .split('\n')
      .map((line) => line.trim())

    expect(lines).toContain('.env*')
    expect(lines).toContain('!.env.example')
  })

  it('仓库不跟踪任何 Next 会自动加载的 env 文件（git archive 会把它带进线上包）', () => {
    // 另一半前提：CI 与 cloudrun-release.sh 用 git archive 取包，只带已跟踪文件。
    // 一旦有人把 .env.local / .env.production 提交进来，凭据就进了线上包，守卫也会误拦线上。
    const tracked = execFileSync('git', ['ls-files', '--', ...NEXT_AUTOLOADED_ENV_FILES], {
      cwd: appRoot,
      encoding: 'utf8',
    }).trim()

    expect(tracked).toBe('')
  })

  it('Docker runner 复制完整 node_modules，容器内才跑得动迁移', () => {
    // prod-deps 瘦身曾把 devDeps 挡在镜像外，导致 sbh-053 启动即 ERR_MODULE_NOT_FOUND；
    // 其中 `find node_modules -name '*.ts' -delete` 对任何运行时读 .ts 的包都是隐患。
    // 同时单层 ~1.1GB 的 node_modules 在平台推向 TCR（ccr.ccs.tencentyun.com）时会在
    // PUT commit 阶段触发 ~90s 响应头超时（sbh-267 / sbh-268），因此必须按非重叠分片
    // 分三层复制（每层 ~300–340MB），并在构建阶段清掉 ~500MB 的 .next/cache。
    const dockerfile = readFileSync(resolve(appRoot, 'Dockerfile'), 'utf8')
    const builderStageStart = dockerfile.search(/^FROM \S+ AS builder$/m)
    const runnerStageStart = dockerfile.search(/^FROM \S+ AS runner$/m)
    expect(builderStageStart).toBeGreaterThanOrEqual(0)
    expect(runnerStageStart).toBeGreaterThan(builderStageStart)
    const deps = dockerfile.slice(0, builderStageStart)
    const builder = dockerfile.slice(builderStageStart, runnerStageStart)
    const runner = dockerfile.slice(runnerStageStart)

    expect(deps).toContain('mv /app/node_modules/.pnpm/@* /app/node_modules-chunks/scoped/.pnpm/')
    expect(deps).toContain('mv /app/node_modules/.pnpm/[a-mA-M]* /app/node_modules-chunks/a-m/.pnpm/')
    for (const stage of [builder, runner]) {
      expect(stage).toContain('COPY --from=deps /app/node_modules-chunks/scoped ./node_modules')
      expect(stage).toContain('COPY --from=deps /app/node_modules-chunks/a-m ./node_modules')
      expect(stage).toContain('COPY --from=deps /app/node_modules ./node_modules')
    }
    expect(builder).toContain('rm -rf .next/cache')
    expect(dockerfile).not.toContain('AS prod-deps')
    expect(dockerfile).not.toContain('pnpm install --prod')
    expect(dockerfile).not.toContain("find node_modules -type f \\( -name '*.map'")
  })

  it('容器启动先跑迁移再由 exec 接管 Web 服务', () => {
    const dockerfile = readFileSync(resolve(appRoot, 'Dockerfile'), 'utf8')

    // `&&`：迁移失败（退出码 1）时绝不启动服务
    // `exec`：next server 取代 shell 成为 PID 1，SIGTERM 才能直达
    expect(dockerfile).toContain(
      'CMD ["sh", "-c", "pnpm exec tsx scripts/migrate-locked.ts && exec env DB_STATEMENT_TIMEOUT_MS=30000 pnpm start"]',
    )
  })

  it('语句超时只给 Web 服务，迁移步骤不带（长 DDL 不能被误杀）', () => {
    const dockerfile = readFileSync(resolve(appRoot, 'Dockerfile'), 'utf8')
    const cmd = dockerfile.split('\n').find((line) => line.startsWith('CMD '))
    expect(cmd, 'Dockerfile 缺少 CMD').toBeDefined()
    const [migrateStep, startStep] = (cmd ?? '').split('&&')

    expect(migrateStep).toContain('scripts/migrate-locked.ts')
    expect(migrateStep).not.toContain('DB_STATEMENT_TIMEOUT_MS')
    expect(startStep).toContain('DB_STATEMENT_TIMEOUT_MS=30000')
    // 不能写进 ENV：那样迁移进程同样会继承。
    expect(dockerfile).not.toMatch(/^ENV\s+DB_STATEMENT_TIMEOUT_MS/m)
  })

  it('迁移脚本在两条收尾路径上都显式退出进程', () => {
    const script = readFileSync(resolve(appRoot, 'scripts/migrate-locked.ts'), 'utf8')

    // Payload adapter 永久占用 client -> pool.end() 永不返回 -> 不显式退出就卡死在 `&&` 前
    expect(script).toContain('exitProcess(0)')
    expect(script).toContain('exitProcess(1)')
  })

  it('运行时代码依赖的包不在 devDependencies', () => {
    // sbh-053 部署失败：Cannot find package 'pinyin-pro' imported from
    // /app/src/domain/shared/slug.ts。slug.ts 是运行时代码，容器启动跑 migrate-locked.ts
    // 时必然加载到，却被放在 devDependencies 里。当时 runner 只装 --prod，于是容器
    // 起不来、探针失败、流量留在旧版本。
    // 现在 runner 复制完整 node_modules，这个错位不再致命，但依赖归类本身仍是错的：
    // 运行时 import 的包就该在 dependencies，别再挪回去。
    const pkg = JSON.parse(readFileSync(resolve(appRoot, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }

    expect(pkg.dependencies).toHaveProperty('pinyin-pro')
    expect(pkg.devDependencies).not.toHaveProperty('pinyin-pro')
  })

  it('发布走代码包上传 + 平台在线构建，不在 CI 里推镜像', () => {
    // 回退依据：CI 推镜像到 ccr.ccs.tencentyun.com 连续失败，最后一次成功上线的
    // sbh-050 就是这条代码包路径产出的。镜像不出境，CI 也不需要 TCR 凭据。
    const workflow = readFileSync(resolve(repositoryRoot, '.github/workflows/deploy.yml'), 'utf8')

    expect(workflow).toContain('DescribeCloudBaseBuildService')
    expect(workflow).toContain('UpdateCloudRunServer')
    expect(workflow).toContain(`ReleaseType: "GRAY"`)
    expect(workflow).toContain('上传代码包并提交灰度版本')
    // 该步骤已拆成两个：等构建结果（始终执行）+ 切流量（受 SHOULD_PROMOTE 控制），
    // 原因见下方「构建失败必须让 job 变红」。
    expect(workflow).toContain('等待新版本构建就绪')
    expect(workflow).toContain('切 10% 灰度')
    expect(workflow).toContain('git archive --format=zip HEAD:payload-office-platform')
    expect(workflow).toContain('3145728')
    expect(workflow).toContain('--http1.1')
    // 重试机制：每次尝试重新拉取预签名 URL 再上传（换新连接）。curl --retry 会复用
    // 同一条连接与 URL；上传步骤的具体约束见下方「上传步骤 / COS 单次 PUT 200s 上限」。
    expect(workflow).toContain('for attempt in 1 2 3 4 5')
    expect(workflow).toContain('fetch_upload_info')

    // 这条路径必须是真正在跑的，不能又被 if: false 关掉。
    expect(workflow).not.toContain('if: ${{ false }}')

    // 镜像路径的残留一律不许留下——它们正是这次回退要去掉的东西。
    expect(workflow).not.toContain('docker/build-push-action')
    expect(workflow).not.toContain('docker/setup-buildx-action')
    expect(workflow).not.toContain('docker/login-action')
    expect(workflow).not.toContain('docker push')
    expect(workflow).not.toContain('DeployType:"image"')
  })

  it('灰度冒烟通过后 promote 全量，失败则 rollback', () => {
    // 切镜像方式（FULL 发布）时 Promote 步骤被删过。代码包路径是 GRAY 发布，
    // 少了 promote 流量会永远停在 90/10，新版本上不了线。
    const workflow = readFileSync(resolve(repositoryRoot, '.github/workflows/deploy.yml'), 'utf8')

    expect(workflow).toContain('cloudrun traffic promote -s sbh')
    expect(workflow).toContain('cloudrun traffic rollback -s sbh')
    expect(workflow).toContain('Promote 全量发布')
  })

  it('冒烟靠 version 认出灰度版本，而不是只看 status', () => {
    // run 31275171164 报 success 但线上版本没换：冒烟打生产域名，流量还在旧版本上，
    // 旧版本健康所以必然通过。canary_ok 必须比对 version，否则这个假成功会重演。
    const workflow = readFileSync(resolve(repositoryRoot, '.github/workflows/deploy.yml'), 'utf8')

    // commit 注入代码包：平台在线构建拿不到 --build-arg，只能走包内文件。
    expect(workflow).toContain(`printf '{"commit":"%s"}\\n' "$GITHUB_SHA"`)
    expect(workflow).toContain('zip -q "$archive" build-info.json')

    // 灰度期记录命中情况但不阻断：run 31300263780 实测切流回显成功后仍 0/50 命中
    // （路由收敛延迟 + 同 IP 粘连），拿它当硬门槛会误杀正常发布。
    expect(workflow).toContain('expected="$GITHUB_SHA"')
    expect(workflow).toContain(`if [ "$version" = "$expected" ]; then`)
    expect(workflow).toContain('::notice::不阻断发布；是否真正上线由 promote 之后的版本校验判定')

    // promote 之后才是硬门槛——100% 流量时判定确定无疑，旧版本过不去这一关。
    expect(workflow).toContain(
      '::error::promote 后线上版本始终不是 $expected —— 全量发布未生效，触发回滚',
    )
    // 允许收敛但要求连续匹配，避免抖动期误判成功。
    expect(workflow).toContain('if [ "$matched" -ge 3 ]; then break; fi')
    expect(workflow).toContain('if [ "$matched" -lt 3 ]; then')
  })

  it('冒烟与全量后验证不会因单次网络层失败直接中断步骤', () => {
    // run 38364936280（2026-10-13）三次尝试：step 跑在 `bash -e` 下，`code=$(curl ...)`
    // 里 curl 超时退出 28 让整句赋值失败、步骤立即退出——第 1 个 /api/health 15s
    // 超时就判发布失败并回滚，后面 49 次根本没发出去。
    for (const name of ['Smoke test（灰度版本健康检查）', '全量发布后验证']) {
      const block = stepBlock(workflow(), name)
      const curlAssignments = block
        .split('\n')
        .filter((line) => !line.trim().startsWith('#') && line.includes('$(curl'))
      expect(curlAssignments.length, `${name} 里应有 curl 调用`).toBeGreaterThan(0)
      for (const line of curlAssignments) {
        // 要么显式丢弃（结果另有校验，如 jq 解析），要么把退出码记进变量再判。
        expect(line, `${name}：curl 失败不能中断步骤`).toMatch(/\|\| (true\)|\w+_exit=\$\?)/)
      }
    }

    // 网络层失败要计数并设上限：服务真挂了仍须判失败，而不是被兜底吞掉。
    const smoke = stepBlock(workflow(), 'Smoke test（灰度版本健康检查）')
    expect(smoke).toContain('max_transport_fail=5')
    expect(smoke).toContain('if [ "$transport_fail" -gt "$max_transport_fail" ]; then')

    // 全量后验证：status 必须为 ok 才认 version，不能因并入循环丢掉这条判定。
    const verify = stepBlock(workflow(), '全量发布后验证')
    expect(verify).toContain(`select(.status == "ok") | .version // ""`)
  })

  it('页面可达性检查要求 curl 退出码为 0，不能只看 http_code', () => {
    // PR #211 Codex 审查：响应头 200 之后正文卡住/截断时 curl 退出 28，-w 仍打印 200。
    // 只看 http_code 会把半截页面当成通过，发布照样成功、不回滚。
    const smoke = stepBlock(workflow(), 'Smoke test（灰度版本健康检查）')
    expect(smoke).toContain('|| curl_exit=$?')
    expect(smoke).toContain('if [ "$curl_exit" != "0" ] || [ "$code" = "000" ] || [ -z "$code" ]; then')
    expect(smoke).toContain('if [ "$home" != "200" ] || [ "$home_exit" != "0" ]; then fail=1; fi')

    const verify = stepBlock(workflow(), '全量发布后验证')
    expect(verify).toContain('if [ "$code" != "200" ] || [ "$curl_exit" != "0" ]; then')
    // `test a && test b` 在 bash -e 下前一项失败不会退出，不能用来当门槛。
    expect(verify).not.toMatch(/^\s*test "\$code" = "200"/m)
  })

  it('页面冒烟与全量后验证显式携带非拦截 UA，避免被 bot-guard(enforce) 判成 curl 403', () => {
    // 病根（run 51269777746，2026-12-23）：生产开启 BOT_GUARD_MODE=enforce 后首次发版，
    // /api/health 走 bypass 全 200，但灰度冒烟与全量后验证的页面探测用裸 curl，默认
    // UA `curl/8.x` 命中 bot-guard DENY_UA_RULES 返回 403，触发误回滚。
    for (const name of ['Smoke test（灰度版本健康检查）', '全量发布后验证']) {
      const block = stepBlock(workflow(), name)
      const uaMatch = block.match(/^\s*SMOKE_UA="([^"]+)"/m)
      expect(uaMatch, `${name} 必须定义非空 SMOKE_UA`).not.toBeNull()
      const ua = uaMatch![1]
      expect(
        classifyUserAgent(ua),
        `${name} 的 SMOKE_UA (${ua}) 不能被 bot-guard UA 规则拦截`,
      ).toMatchObject({ deny: false })

      const pageCurlLines = block
        .split('\n')
        .filter(
          (line) =>
            !line.trim().startsWith('#') &&
            line.includes('$(curl') &&
            !line.includes('/api/health'),
        )
      expect(pageCurlLines.length, `${name} 应包含页面探测 curl`).toBeGreaterThan(0)
      for (const line of pageCurlLines) {
        expect(line, `${name} 页面探测必须显式带 -A "$SMOKE_UA"`).toContain('-A "$SMOKE_UA"')
      }
    }

    const releaseScript = readFileSync(
      resolve(repositoryRoot, 'scripts/cloudrun-release.sh'),
      'utf8',
    )
    const smokeFnStart = releaseScript.indexOf('cmd_smoke() {')
    expect(smokeFnStart, '找不到 cmd_smoke()').toBeGreaterThan(-1)
    const smokeFn = releaseScript.slice(smokeFnStart, releaseScript.indexOf('\n}', smokeFnStart))
    const localUaMatch = smokeFn.match(/SMOKE_UA="([^"]+)"/)
    expect(localUaMatch, 'scripts/cloudrun-release.sh 的 cmd_smoke 必须定义 SMOKE_UA').not.toBeNull()
    expect(classifyUserAgent(localUaMatch![1])).toMatchObject({ deny: false })
    expect(smokeFn).toContain('-A "$SMOKE_UA"')
  })

  it('等待部署记录就绪后再切流，并允许稳定旧版本健康接口返回 404', () => {
    const workflow = readFileSync(resolve(repositoryRoot, '.github/workflows/deploy.yml'), 'utf8')

    expect(workflow).toContain(`case "$deploy_status" in`)
    expect(workflow).toContain('normal)')
    expect(workflow).toContain('build_failed|deploy_failed)')
    expect(workflow).toContain('Smoke test（灰度版本健康检查）')
    expect(workflow).toContain('canary_ok=0')
    // 灰度期间请求可能命中尚无该路由的稳定旧版本，404 不算失败。
    expect(workflow).toContain(`if [ "$code" = "404" ]; then`)
  })
})

describe('部署流水线 / 构建失败必须让 job 变红', () => {
  /**
   * 病根（CloudRun sbh-096 / GitHub run 32119795967）：GitHub 报 success，CloudBase
   * 侧却是 build_failed。提交步骤只用 `jq -e '.data.TaskId'` 确认接口受理，而真正判
   * 构建结果的轮询挂着 `if: env.SHOULD_PROMOTE == 'true'`——push 触发的部署整步跳过，
   * 构建后来挂了没有任何信号。没人会去复查一次"成功"的部署。
   *
   * 守护不变量：等构建结果的步骤**不带** SHOULD_PROMOTE 门；切流量才带。
   */
  it('等待构建就绪的步骤始终执行，不受 SHOULD_PROMOTE 控制', () => {
    const block = stepBlock(workflow(), '等待新版本构建就绪')
    // 判的是 `if:` 门而不是字面出现——步骤注释里就解释了「为什么没有这个门」，
    // 用 not.toContain 会把注释里的提及也当成门（第一版就是这么误报的）。
    expect(block).not.toMatch(/^\s*if:.*SHOULD_PROMOTE/m)
  })

  it('该步骤确实会在构建失败时退出非零', () => {
    const block = stepBlock(workflow(), '等待新版本构建就绪')
    expect(block).toContain('build_failed|deploy_failed')
    expect(block).toContain('exit 1')
  })

  it('版本创建失败（create_failed 等平台侧 *failed* 态）立即退出，不再空转等满轮次', () => {
    // 2026-09-17 sbh-194 / run 35244832897：镜像已 `Image pushed successfully`，版本却在建好
    // 4 秒后被平台判 `check_build_image : fail, [ErrorCode]:300502, build not found`，
    // ImageUrl 为空、版本已死。部署记录状态 create_failed 不在任何分支里，落到 `*)` 继续
    // sleep，空转到 job 25 分钟上限被取消（手动重跑的 sbh-195 同样如此）。
    const block = stepBlock(workflow(), '等待新版本构建就绪')
    const caseAt = block.indexOf('case "$deploy_status" in')
    expect(caseAt, '等待循环里找不到 case "$deploy_status"').toBeGreaterThan(-1)
    const body = block.slice(caseAt)

    // 分支模式：点名 create_failed，同时兜住其它没见过的 *failed* 态
    const FAILED_BRANCH = /^[ \t]*create_failed\|\*failed\*\)\s*$/m
    expect(body).toMatch(FAILED_BRANCH)
    // 兜底 `*)` 必须排在它之后，case 首个命中即止，反过来 *failed* 永远轮不到
    const failedAt = body.search(FAILED_BRANCH)
    const defaultAt = body.search(/^[ \t]*\*\)\s*$/m)
    expect(defaultAt, '兜底 *) 分支应排在 create_failed|*failed*) 之后').toBeGreaterThan(failedAt)

    // 分支正文：打印部署记录、拉平台 processLogs、给出 rerun 命令、退出非零
    const branch = body.slice(failedAt, body.indexOf(';;', failedAt))
    expect(branch).toContain('.data.DeployRecords[]')
    expect(branch).toContain('DescribeCloudRunProcessLog')
    // rerun 命令要带**触发时的 ref**：workflow_dispatch 重发历史 ref 失败时，硬编码
    // `--ref master` 会把 master HEAD 发出去而不是重试那次发布（PR #200 Codex 评审指出）。
    // 自动 workflow_run 路径上 GITHUB_REF_NAME 就是 master，两条路径一个写法。
    expect(branch).toContain('gh workflow run deploy.yml -f promote=true --ref $GITHUB_REF_NAME')
    expect(branch).not.toContain('--ref master')
    expect(branch).toMatch(/^[ \t]*exit 1\s*$/m)
  })

  /**
   * 2026-08-26：本条与下一条**整体反向重写**。
   *
   * 上一版守的是「只能手动触发」（`6e3861b`，2026-08-18）。那次改动的真实病根是
   * **自动触发一律 `promote=false`**——每次合并 master 都构建一个 0% 流量、永远
   * 没人用的 GRAY 版本，白烧约 8 分钟平台构建和一个版本号，真发布时同一个 commit
   * 还要再构建一遍（sbh-096 就是这么一个「为没人用而构建」的版本，且它在镜像推送
   * 阶段挂掉）。当时把「自动」整个砍掉，是把病根和症状一起砍了。
   *
   * 现在恢复自动触发，但**带 promote**：构建出来就上线，那笔浪费不复存在。
   * 所以这一条现在守的是三件事的**组合**，缺一条就退回旧病：
   *   1. 有 workflow_run 触发（自动）
   *   2. job 自己判 conclusion（闸门红了不能发）
   *   3. 自动路径 SHOULD_PROMOTE 为真（构建了就要用）
   *
   * 判 YAML 键与表达式引用，而不是字面出现——文件顶部注释要讲清这段来龙去脉，
   * 直接 toContain/not.toContain 会被自己的注释绊倒（原作者在这上面踩中过两次）。
   */
  it('合并 master 自动接力发布：workflow_run + 判 conclusion + 自动路径 promote', () => {
    const yaml = workflow()

    // 1. 自动触发存在，且盯的是 quality.yml 的 master 分支
    expect(yaml).toMatch(/^\s*workflow_run:/m)
    expect(yaml).toContain("workflows: ['Quality and migration baseline']")
    expect(yaml).toMatch(/workflow_run:[\s\S]{0,200}branches:\s*\[master\]/)

    // 2. types: [completed] 上游失败也会触发，job 必须自己判结论。
    //    少了这一条，闸门红着也会照样发布——这是本次改动最危险的失手方式。
    expect(yaml).toMatch(
      /if:[\s\S]{0,160}github\.event\.workflow_run\.conclusion == 'success'/,
    )

    // 3. 自动路径必须切流量。写成 `github.event_name == 'workflow_run' || inputs.promote`：
    //    若退化成 `&& inputs.promote` 之类，就又变成「构建了却没人用」。
    expect(yaml).toMatch(
      /SHOULD_PROMOTE:\s*\$\{\{\s*github\.event_name == 'workflow_run' \|\|/,
    )

    // 4. checkout 必须钉上游 run 的 head_sha，否则期间又推一次 master 就会发错代码
    expect(yaml).toContain('github.event.workflow_run.head_sha')

    // 5. 手动入口保留（重发历史 ref / 只出 GRAY 版本），但不再是唯一入口
    expect(yaml).toContain('workflow_dispatch')
  })

  it('上游 quality.yml 的 paths 覆盖 deploy.yml，否则改本文件时链路静默失联', () => {
    // workflow_run 只有在上游**真的跑了**的时候才会接力。quality.yml 的 push/PR
    // 都带 paths 过滤，漏掉 deploy.yml 就会出现「改了发布链路却没人跑闸门、
    // 也没触发部署」——静默，不报错。
    const quality = readFileSync(
      resolve(repositoryRoot, '.github/workflows/quality.yml'),
      'utf8',
    )
    expect(quality).toMatch(/^name: Quality and migration baseline$/m)
    // push 与 pull_request 两个块各要有一份
    const hits = quality.match(/'\.github\/workflows\/deploy\.yml'/g) ?? []
    expect(hits.length, 'quality.yml 的 push 与 pull_request 都应覆盖 deploy.yml')
      .toBeGreaterThanOrEqual(2)
  })

  /**
   * 文档不得再声称「只能手动触发 / 合并 master 什么都不发生」。
   *
   * ## 为什么这条值得单独守（方向变了，理由没变）
   *
   * `6e3861b`（2026-08-18）移除自动触发时**只改了 workflow，没改文档**，于是四处
   * 文档整整七天都在说「push 到 master 即自动上线」。上一版守卫是绿的，因为它只
   * 断言 YAML，不管文档怎么写。代价在 2026-08-25 兑现：合并两个 PR 时据此告知
   * 「会触发自动部署到生产」，实际什么都没发生，差点把未上线的修复当成已上线。
   *
   * 2026-08-26 把触发改回自动并带 promote，这条守卫**整体反向重写**：现在漂移的
   * 方向反过来了——文档若还写着「只能手动」「合并什么都不发生」，会让人以为合并
   * 是安全的、可以先合着放几天，而实际上一合就进生产。这个方向的错更危险：
   * 上一次的后果是「以为发了其实没发」，这一次是「以为没发其实发了」。
   *
   * **陈述性文档也是接口。** 它被人和 agent 当作事实源读取，写错了不会有任何
   * 运行期信号——这正是它需要测试的理由。
   *
   * ## 判据：直接匹配「手动才会发布」这类断言措辞
   *
   * 不逐字匹配某句话（那样换个说法就绕过去了），而是判**断言本身**。
   * 带否定/历史标记（不再 / 已改为 / 曾经 / 注：当时…）的行是刻意保留的沿革说明，
   * 放行——把「曾经如此、现已改变」写清楚，本身就是防漂移的一部分。
   *
   * 保留原作者踩过的两个坑作为设计约束：
   *   1. 不能只判词共现（「合并即进入发布候选」这类正确表述会被误判）
   *   2. 不能要求出现触发动词（原始错句「默认分支 master 触发 CI 自动部署」没有动词）
   */
  it('文档与 workflow 不得再声称「只能手动触发 / 合并不会部署」', () => {
    // 前提：workflow 确实是 workflow_run 自动接力。哪天又改回手动，本守卫应当整体重来。
    expect(
      workflow(),
      'deploy.yml 去掉了 workflow_run —— 本守卫方向需要同步反转',
    ).toMatch(/^\s*workflow_run:/m)

    const DOCS = [
      'CLAUDE.md',
      'AGENTS.md',
      'DEPLOYMENT.md',
      '.github/workflows/deploy.yml',
      'payload-office-platform/CLAUDE.md',
      'payload-office-platform/AGENTS.md',
    ]
    /**
     * 禁止的**断言本身**（现在方向反过来了：不得声称发布是手动的 / 合并无事发生），
     * 而不是「手动 + 部署」这种词共现——deploy.yml 保留了 workflow_dispatch 手动
     * 入口，正常描述它并不违规，违规的是声称它是**唯一**入口。
     *
     * 沿用上一版用血换来的两条设计约束：不判词共现、不要求出现触发动词。
     * **这条测试本身就是「绿灯不等于有效」的例子**——必须反向验证过才算数，
     * 见本次提交信息里记录的反验结果。
     */
    const FORBIDDEN = [
      /只能手动/,
      /仅能手动/,
      /不(会|再)触发任何部署/,
      /(合并|push|推送|merge).{0,16}master.{0,16}(什么都不|不会).{0,8}(发生|部署|上线)/i,
      /master.{0,8}(本身)?不触发(任何)?部署/,
      /发布是显式动作/,
      /(发布|上线|部署).{0,8}只(能|有).{0,12}(手动|workflow_dispatch)/,
    ]
    /**
     * 放行：标注为历史/沿革/更正的行，或明确在讲手动入口的**附加**用途。
     * 把「曾经如此、现已改变」写清楚，本身就是防漂移的一部分——不是漏洞，是出口。
     */
    const NEGATED =
      /曾经|原先|此前|不再|已改为|已恢复|已于|已移除|已作废|注：当时|历史|错|~~|❌|20\d\d-\d\d-\d\d/

    const offenders: string[] = []
    for (const rel of DOCS) {
      const full = resolve(repositoryRoot, rel)
      let text: string
      try {
        text = readFileSync(full, 'utf8')
      } catch {
        continue // 文件不存在就跳过，不因为挪了个文件把测试搞红
      }
      text.split('\n').forEach((line, i) => {
        if (NEGATED.test(line)) return
        if (FORBIDDEN.some((re) => re.test(line))) {
          offenders.push(`${rel}:${i + 1}  ${line.trim()}`)
        }
      })
    }

    expect(
      offenders,
      '这些行声称发布只能手动 / 合并 master 不会部署，而 deploy.yml 已由 quality.yml\n' +
        '的 workflow_run 自动接力并全量切流：\n' +
        offenders.join('\n') +
        '\n合并到 master 即上线（闸门通过后自动 promote）。' +
        '若确实在描述沿革，请把「曾经 / 已改为 / 注：当时」或日期写进同一行。',
    ).toEqual([])
  })

  it('切流量仍然受 SHOULD_PROMOTE 控制（不能顺手把流量门也拆了）', () => {
    const yaml = workflow()
    for (const step of ['切 10% 灰度', 'Promote 全量发布']) {
      expect(stepBlock(yaml, step), `${step} 应保留流量门`).toMatch(
        /^\s*if:.*SHOULD_PROMOTE/m,
      )
    }
  })
})

describe('Umami 采集的构建期/运行期环境（OPT-064b）', () => {
  const dockerfile = () => readFileSync(resolve(appRoot, 'Dockerfile'), 'utf8')

  /** 取某个构建阶段的正文（到下一个 `FROM` 为止） */
  function stage(text: string, name: 'builder' | 'runner'): string {
    const start = text.indexOf(`AS ${name}`)
    expect(start, `Dockerfile 里找不到 ${name} 阶段`).toBeGreaterThan(-1)
    const next = text.indexOf('\nFROM ', start)
    return next === -1 ? text.slice(start) : text.slice(start, next)
  }

  /** 从一段 Dockerfile 里抽出 `ENV KEY=VALUE` 映射 */
  function envOf(block: string): Record<string, string> {
    const out: Record<string, string> = {}
    for (const line of block.split('\n')) {
      const m = /^ENV\s+([A-Z0-9_]+)=(.*)$/.exec(line.trim())
      if (m) out[m[1]] = m[2]
    }
    return out
  }

  const UMAMI_KEYS = [
    'NEXT_PUBLIC_ANALYTICS_ENABLED',
    'NEXT_PUBLIC_UMAMI_SRC',
    'NEXT_PUBLIC_UMAMI_WEBSITE_ID',
  ] as const

  it('builder 阶段提供三个 NEXT_PUBLIC_UMAMI 变量（客户端 bundle 靠构建期内联）', () => {
    // Next 把 NEXT_PUBLIC_* 内联成字面量。缺了它们，浏览器侧 resolveUmamiConfig()
    // 恒为 null：脚本不注、adapter 退化 Noop，采集静默归零。
    const env = envOf(stage(dockerfile(), 'builder'))
    for (const key of UMAMI_KEYS) {
      expect(env[key], `builder 阶段缺 ${key}`).toBeTruthy()
    }
  })

  it('runner 阶段的三个值与 builder 逐字一致', () => {
    // next.config.ts 顶层 import 了 security-headers，按 NEXT_PUBLIC_UMAMI_SRC
    // 往 CSP 的 script-src 追加 Umami origin。两个阶段一旦漂移（典型：换域名只改了
    // builder），CSP 会拦掉采集脚本——而 CSP 拦截除控制台一行外**没有任何症状**。
    const text = dockerfile()
    const builder = envOf(stage(text, 'builder'))
    const runner = envOf(stage(text, 'runner'))
    for (const key of UMAMI_KEYS) {
      expect(runner[key], `runner 阶段缺 ${key}`).toBeTruthy()
      expect(runner[key], `${key} 在 builder/runner 两个阶段不一致`).toBe(builder[key])
    }
  })

  it('CSP 的 script-src 由 NEXT_PUBLIC_UMAMI_SRC 驱动，没有把域名写死', () => {
    // 写死域名会让预发/本地生产构建的脚本被 CSP 拦掉，且改域名时必然漏改一处。
    const headers = readFileSync(resolve(appRoot, 'src/lib/security-headers.ts'), 'utf8')
    expect(headers).toContain('process.env.NEXT_PUBLIC_UMAMI_SRC')
    expect(headers).not.toContain('umami-286300-10-1253925058')
  })
})

describe('上传步骤 / COS 单次 PUT 200s 上限', () => {
  /**
   * 病根（run 34699498622 / 34702931927，2026-09-12）：跨境链路慢到 <13KB/s 时，
   * 2.6MB 的包传不进 200s，COS 收完整个请求体后回 `400 UserNetworkTooSlow`。同一台
   * runner 的 4 次重试速度相近，4×~3.5min 全挂共 16 分钟；rerun 换机器才过。
   *
   * 当时的实现 `curl --fail` 把 COS 的 XML 错误体丢掉了，日志里只剩 `curl: (22) 400`，
   * 于是前两轮归因（预签名 URL 过期 / 连接被重置）都猜错——URL 窗口实际是 7 天。
   * 本地对同一预签名 URL 用 --limit-rate 复现：≤200s 一律 200，≥205s 一律 400，
   * 300KB 用 10KB/s 传 30s 照样 200（判的是时长不是速率）。证据见
   * artifacts/verification/ci-upload/。
   *
   * 守护三条：
   *   1. 错误体必须进日志（不带 --fail，响应体落盘、失败时 cat）；
   *   2. --max-time 由 COS 上限推出，不再是拍脑袋的 300；
   *   3. --speed-limit 由「包体积 / 上限」推出，达不到的连接早断早换，而不是 1KB/s
   *      那种只防死连接的门槛（它对 12KB/s 的慢传视而不见，陪跑到 400）。
   */
  const block = () => stepBlock(workflow(), '上传代码包并提交灰度版本')

  /** 只看 curl 调用本身，不把注释里的提及算进去 */
  const curlCall = () => {
    const b = block()
    const start = b.indexOf('stats=$(curl')
    expect(start, '上传步骤里找不到 stats=$(curl 调用').toBeGreaterThan(-1)
    const end = b.indexOf('"$upload_url")', start)
    expect(end, 'curl 调用没有以 "$upload_url") 收尾').toBeGreaterThan(start)
    return b.slice(start, end)
  }

  it('不用 --fail，把 COS 的 XML 错误体（<Code>/<Message>/<RequestId>）打进日志', () => {
    const call = curlCall()
    expect(call).not.toContain('--fail')
    expect(call).toContain('--output "$upload_resp"')
    expect(call).toContain("--write-out '%{http_code}")
    const b = block()
    expect(b).toContain('cat "$upload_resp"')
    // 状态码自己判：curl 不带 --fail 时 400 也是 exit 0，必须显式比对
    expect(b).toContain('[ "$http_code" = "200" ]')
  })

  it('--max-time 与 --speed-limit 都由 COS 上限推出，不写死', () => {
    const b = block()
    expect(b).toContain('COS_PUT_CAP=200')
    expect(b).toContain('need_bps=$(( archive_bytes / COS_PUT_CAP + 1 ))')
    const call = curlCall()
    // 比上限多留 10s：上限内传不完的由 COS 回 400（错误体是证据），curl 只兜底
    expect(call).toContain('--max-time $(( COS_PUT_CAP + 10 ))')
    expect(call).toContain('--speed-limit "$need_bps"')
    expect(call).toContain('--speed-time 30')
    expect(call).not.toContain('--max-time 300')
    expect(call).not.toContain('--speed-limit 1024')
  })

  it('每次尝试重新拉取预签名 URL（换新连接），失败提示指向 rerun 而不是重试到底', () => {
    const b = block()
    expect(b).toContain('for attempt in 1 2 3 4 5; do')
    // fetch 必须在 for 循环体内，而不是循环外只拉一次
    const loopStart = b.indexOf('for attempt in')
    // Windows 工作树可能是 CRLF，别拿 '\n' 硬匹配
    expect(b.slice(loopStart)).toMatch(/^\s*fetch_upload_info\s*$/m)
    expect(b).toContain('UserNetworkTooSlow')
  })

  it('UpdateCloudRunServer 没返回 TaskId 时把响应打进日志，而不是 jq -e 静默退出', () => {
    // run 34707113809：上传 125s 一次过，提交 GRAY 版本被拒，日志里只有
    // `Process completed with exit code 1`——同一类「吞错」，只能盲目 rerun。
    const b = block()
    const submitAt = b.indexOf('UpdateCloudRunServer')
    expect(submitAt).toBeGreaterThan(-1)
    const tail = b.slice(submitAt)
    expect(tail).toContain(`if ! jq -e '.data.TaskId | numbers' "$deploy_info" >/dev/null; then`)
    expect(tail).toContain('cat "$deploy_info"')
    expect(tail).toContain('exit 1')
    // 裸的 jq -e（不在 if 里）不许回来
    expect(tail).not.toMatch(/^\s*jq -e '\.data\.TaskId \| numbers' "\$deploy_info" >\/dev\/null\s*$/m)
  })
})
