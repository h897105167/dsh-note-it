/**
 * 按 agent 控制技能可见性。
 *
 * 第一版的做法是「把启用的技能重新提供一遍」，这在宿主的合并规则下是错的：
 * 注册表把全局层与该 agent 作用域链合并，最近层的同名条目直接胜出；只是少提供
 * 一条，并不会挡住外层那条。所以要真正禁用，必须为每个被禁的技能注册一条同名
 * 条目，把 `modelInvocable` 与 `userInvocable` 都设为 false——列目录和按名加载
 * 读的是同一份合并视图，两条路径就都拒绝了。
 *
 * 另一个被审查指出的语义错误：空启用表曾经被当成「全部放行」。规范是
 * 「空列表 = 全部禁用」，所以这里不再有放行分支；想让初始模式全开，就在建模式时
 * 显式写入启用表。
 *
 * @module dsh-note-it/skill-gate
 */

/** 本插件注册的提供者名，用来识别并剔除自己的行。 */
export const GATE_PROVIDER = 'dsh-note-it-gate'

/**
 * 决定一个 agent 现在允许哪些技能。
 *
 * 项目覆盖开启时，项目列表就是全部答案；否则用当前模式的启用表。两种情况下
 * 「空」都表示全禁用，不是全放行。
 *
 * @param {object} state - 全局状态。
 * @param {object} mode - 生效模式。
 * @param {object} [project] - 项目半边。
 * @returns {Set<string>} 允许的技能名。
 */
export function allowedSkills(state, mode, project) {
  void state
  if (project !== undefined && project !== null && project.enabled === true && project.skillsOverride === true) {
    return new Set(project.skills ?? [])
  }
  const table = mode.skills ?? {}
  return new Set(Object.keys(table).filter((name) => table[name] === true))
}

/**
 * 技能注册表还没就绪时的占位门控。
 *
 * 插件 apply 与 skills 服务初始化的先后顺序由宿主决定。直接返回空实现会让
 * 这个进程里的开关永久失效；这里记下要装门控的 agent，等服务通过 inject
 * 就绪后真正建门控，再把积压的 agent 补上。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {object} api - 与 createSkillGate 相同的依赖。
 * @returns {object} 门控控制面。
 */
function deferredSkillGate(ctx, api) {
  let inner
  let disposed = false
  const queue = []
  try {
    ctx.inject(['skills'], (scoped) => {
      if (disposed || inner !== undefined) return
      inner = createSkillGate(scoped, api)
      for (const agent of queue.splice(0)) {
        try { void inner.refresh(agent) } catch { /* 单个失败不影响其余 */ }
      }
    })
  } catch (error) {
    api.log('技能门控不可用：' + messageOf(error))
  }
  return {
    refresh(agent) {
      if (disposed) return
      if (inner !== undefined) return inner.refresh(agent)
      if (agent !== null && agent !== undefined && queue.length < 200) queue.push(agent)
      return undefined
    },
    async resample() { if (inner !== undefined) await inner.resample() },
    invalidate() { if (inner !== undefined) inner.invalidate() },
    isSelfInvalidating() { return inner?.isSelfInvalidating() ?? false },
    dispose() {
      disposed = true
      queue.length = 0
      if (inner !== undefined) inner.dispose()
    },
  }
}

/**
 * 建立一个按 agent 隔离的技能门控。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {object} api
 * @param {Function} api.modeFor - 由工作区解析出 { state, mode, project }。
 * @param {Function} api.workspaceOf - 由 agent 解析出工作区。
 * @param {Function} api.log - 日志。
 * @param {Function} api.isOwn - 判断是否本插件自己的子会话。
 * @returns {{ dispose: Function, refresh: Function }} 控制面。
 */
export function createSkillGate(ctx, api) {
  const { modeFor, workspaceOf, log, isOwn } = api
  const skills = safeService(ctx, 'skills')
  if (skills === undefined || typeof skills.registerProvider !== 'function') {
    // 不在启动时放弃：宿主可能先加载插件再初始化技能服务，这里等服务就绪
    // 再建真正的门控，并把此前要求安装的 agent 补上。
    return deferredSkillGate(ctx, { modeFor, workspaceOf, log, isOwn })
  }

  /** 每个 agent 一个门控，互不影响；弱引用避免留住已销毁的 agent。 */
  const gates = new WeakMap()
  /** 装过门控的 agent，供重新采样时遍历（WeakMap 不可遍历）。 */
  const installed = new Set()
  /** 供撤销用：插件卸载时逐个释放。 */
  const disposals = new Set()
  /**
   * 每个 agent 的外部技能目录快照。
   *
   * 为什么是快照而不是每次去问宿主：宿主遍历 provider 的过程中会调用本插件的
   * `list()`，在里面再次调用 `skills.list()` 会重复进入同一次收集。所以在装门控时
   * 采样一次外部目录，之后只用模式表决定放行还是遮蔽；模式表每次都重新读，因此
   * 开关技能仍然即时生效。
   */
  const catalogs = new WeakMap()
  /** 采样进行中的 promise：list() 先等它，避免读到半成品目录。 */
  const catalogWaiters = new WeakMap()
  /**
   * 门控安装完成的 promise。
   *
   * `refresh()` 在 agent/created 里被等待：宿主会在同一个广播里继续装配首轮，
   * 不等注册完成的话，第一步取快照时门控还没进注册表，首轮目录就是「全放行」。
   * 已装过的 agent 直接返回这个 promise，不重复注册。
   */
  const installations = new WeakMap()
  /**
   * 采样序号：只允许最新一次采样落地。
   *
   * 路由拨开关、skills/change、启动补挂都会触发重采样；两次采样并发时，先发的
   * 那次可能后完成，把新样本覆盖成旧目录，刚装上的技能就漏了遮蔽。每次采样领
   * 一个号，回来时号不是最新的就丢弃结果。
   */
  const sampleSeq = new WeakMap()
  /** 最近一次采样是否成功；失败时保留旧样本并安排一次重试。 */
  const sampleOk = new WeakMap()
  /** 插件已卸载：在途补挂不得再注册 provider。 */
  let closed = false
  /** 失败重采样的一次性定时器，卸载时清掉。 */
  let retryTimer = null
  /** 剩余的自动重试次数：连续失败不能无限重试。 */
  let retriesLeft = 2
  /**
   * 每个门控注册的宿主失效句柄。
   *
   * 宿主的技能目录按 `cwd + scope 链 + revision` 缓存；我们的 provider 每次
   * `list()` 都重读模式表，但目录内容变了不会自己增加宿主的 revision，宿主就
   * 一直回放第一次收集的旧目录——开关看起来写了，实际模型和斜杠菜单都读旧表。
   * `registerProvider` 给的控制对象里 `invalidate()` 正是为此存在：登记后每次
   * 开关变化调用它，宿主才会丢掉缓存并通知观察者。
   */
  const invalidators = new Set()
  /** 当前是否正在执行本门控自己触发的 invalidate；同步事件监听据此忽略自激。 */
  let selfInvalidating = 0

  /**
   * 读一次外部技能目录，剔除本插件自己贡献的行。
   *
   * @param {object} agent - 目标 agent。
   * @returns {object[]} 外部技能行。
   */
  const sampleCatalog = async (agent) => {
    const seq = (sampleSeq.get(agent) ?? 0) + 1
    sampleSeq.set(agent, seq)
    try {
      // 采样必须和模型看到的是同一份目录：带这个 agent 的作用域，才包含内置与
      // 运行时技能；不带就只有 profile 自己装的那几个，其余的名字进不了样本，
      // 门控也就永远遮蔽不了它们——开关拨了等于没拨。
      let cwd
      try {
        cwd = workspaceOf(agent)
      } catch {
        cwd = undefined
      }
      const rows = await skills.list(cwd === undefined
        ? { scope: agent, noteItSample: true }
        : { cwd, scope: agent, noteItSample: true })
      // 更晚的采样已经发出：这次结果可能比当前样本旧，直接丢弃，不能覆盖。
      if (sampleSeq.get(agent) !== seq) return catalogs.get(agent) ?? []
      const outer = rows.filter((row) => row.provider !== GATE_PROVIDER)
      catalogs.set(agent, outer)
      sampleOk.set(agent, true)
      return outer
    } catch (error) {
      // 一次失败的采样不能把样本清空：样本空了，门控就产不出遮蔽候选，
      // 所有被禁用的技能会重新出现在目录里（fail-open），开关看起来「又没反应」。
      // 保留上一次成功的样本，等下一轮重采样再纠正。
      log('门控采样失败：' + messageOf(error))
      if (sampleSeq.get(agent) === seq) sampleOk.set(agent, false)
      const previous = catalogs.get(agent)
      if (previous !== undefined) return previous
      if (sampleSeq.get(agent) === seq) catalogs.set(agent, [])
      return []
    }
  }

  /**
   * 读该 agent 已采样的外部目录。
   *
   * @param {object} agent - 目标 agent。
   * @returns {object[]|undefined} 采样结果，未采样时为 undefined。
   */
  const catalogFor = (agent) => catalogs.get(agent)

  /**
   * 为一个 agent 生成提供者。
   *
   * 宿主 dsh-skill 对 provider 有明确契约（lib/index.js），照它写才生效：
   *
   * - `list()` 返回数组或 `{ candidates, complete }`（:427）；
   * - 每个候选的 `provider` 必须等于**本 provider 的 name**（:475 校验，否则整条被丢弃）；
   * - 候选必须有非空 description、合法 invocation、数字 rank、字符串 source（:465-477）；
   * - 同层内同名候选先按优先级排序，再 first-wins（:325-338）。
   *
   * 所以门控只产出**禁用**名字的同名候选，`provider` 写 GATE_PROVIDER；启用项
   * 不产出候选，交回外层 provider 提供定义。
   *
   * 注意不要再调用 `skills.list()`：宿主遍历 provider 时就在调用本方法，再次进入会
   * 重复收集同一张表，并且把自己的行再算一遍。
   *
   * @param {object} agent - 目标 agent。
   * @returns {object} SkillProvider。
   */
  const providerFor = (agent) => ({
    name: GATE_PROVIDER,

    /**
     * 只返回被禁用名字的遮蔽候选。
     *
     * 启用的名字**不**在这里重新提供：外层 provider 的候选本来就该胜出，让门控
     * 再产一条同名的「放行行」会把 `skills.get()` 指回门控自己——门控的 `get()`
     * 又要问宿主，形成自递归；丢掉 scope 去查全局只能碰巧躲开递归，却加载不到
     * 挂在本 agent 作用域里的技能。少提供一条，外层那条就自然可见、可加载。
     *
     * 禁用仍然必须产出同名候选，并把 model/user 两个入口都设成 false：宿主是
     * 「最近层同名直接胜出、同层 rank 小者胜」，只少提供一条挡不住外层。
     *
     * @param {object} options - 宿主查询选项。
     * @returns {Promise<object[]|object>} 候选技能或观察结果。
     */
    async list(options) {
      // 采样请求自己带标记：只有它在重采期间让路，别的并发 skills.list()
      // 仍读旧样本，不能把禁用技能临时放成可调用。complete:false 还让宿主
      // 不要把这次「绕过门控」的目录写进缓存。
      if (options?.noteItSample === true) return { candidates: [], complete: false }
      try {
        // 工作区解析失败时退回宿主本次查询自带的 cwd。斜杠菜单与技能工具都会传
        // cwd；丢了它门控会返回空集合，等于对外层技能 fail-open。
        let workspaceRoot
        try {
          workspaceRoot = workspaceOf(agent)
        } catch {
          workspaceRoot = typeof options?.cwd === 'string' ? options.cwd : ''
        }
        const { state, mode, project } = await modeFor(workspaceRoot)
        const allowed = allowedSkills(state, mode, project)
        // 基础目录在装门控时采样，这里等它完成；判权只按模式表，所以开关技能仍即时生效。
        // 等到「最新」的采样：等待期间可能又发起了一次重采样，只等旧 promise
        // 会拿着刚被替换的旧样本返回，遮蔽表落后于用户的最后一次拨动。
        let pending = catalogWaiters.get(agent)
        for (let guard = 0; pending !== undefined && guard < 8; guard += 1) {
          await pending
          const next = catalogWaiters.get(agent)
          if (next === pending) break
          pending = next
        }
        const rows = agent !== null && agent !== undefined ? (catalogFor(agent) ?? []) : []

        const out = []
        for (const row of rows) {
          if (allowed.has(row.name)) continue
          out.push({
            name: row.name,
            description: typeof row.description === 'string' && row.description !== '' ? row.description : '—',
            source: typeof row.source === 'string' && row.source !== '' ? row.source : 'runtime',
            provider: GATE_PROVIDER,
            // 宿主内置技能 rank 600、运行时技能 250；0 保证同层遮蔽一定胜出。
            rank: 0,
            ...typeof row.path === 'string' && row.path !== '' ? { path: row.path } : {},
            locator: { name: row.name, pass: false },
            invocation: { modelInvocable: false, userInvocable: false },
            ...row.metadata === undefined ? {} : { metadata: row.metadata },
          })
        }
        return { candidates: out, complete: true }
      } catch (error) {
        log('门控列举失败：' + messageOf(error))
        return { candidates: [], complete: false }
      }
    },

    /**
     * 按名加载。门控只拥有被遮蔽的名字，这里必须拒绝。
     *
     * 不能转去问宿主：宿主会再次选中这条门控候选，形成自递归；去掉 scope 绕开
     * 又会丢掉 agent 作用域里的技能。启用项根本不会走到这里——门控不再为它们
     * 产出候选。
     *
     * @returns {Promise<undefined>} 永远没有定义。
     */
    async get() {
      return undefined
    },
  })

  /**
   * 给一个 agent 装上（或刷新）门控。
   *
   * 宿主的提供者按注册序生效，启用表变了之后必须重建提供者才能看到新结果，
   * 所以这里保存一个 rev，变化时先释放旧的再注册新的。
   *
   * @param {object} agent - 目标 agent。
   * @returns {void}
   */
  /**
   * 在某个 agent 的作用域里装上门控。
   *
   * 为什么不能直接读 `agent.ctx.skills`：Cordis 的 context 是代理，服务读取按
   * **fiber 的 inject 声明**放行（cordis lib/index.js:1043 `if (impl || name in
   * fiber.inject)`，否则 :1064 抛 `cannot get property "skills" without inject`）。
   * 这条权限挂在 fiber 上，同一个 ctx 无法临时获得，所以「读到就注册、读不到就算了」
   * 只会让门控在真实宿主里永远装不上——技能开关变成摆设，等于 fail-open。
   *
   * 正确做法是在该 agent 的 scope 里用 inject 起一个子插件：子 fiber 声明了 skills，
   * 就能真正注册 provider；父侧只保留 fiber 句柄，卸载时释放它，provider 随子 fiber
   * 一并撤销。整个过程包在 try 里，任何异常都只记日志，不往外抛——否则
   * agent/created 监听抛错会让 dsh-agent 的 announce 失败，宿主回滚 initializeAgent
   * 并 detach 会话，客户端收到 api-session/removed 后把会话永久标成 removed。
   *
   * @param {object} agent - 目标 agent。
   * @returns {void}
   */
  const ensure = (agent) => {
    if (closed) return
    if (agent === null || agent === undefined) return
    if (isOwn !== undefined && isOwn(agent)) return
    const agentCtx = agent.ctx
    if (agentCtx === null || agentCtx === undefined) return

    // 一个 agent 只注册一次。provider 每次被调用都重读当前状态，所以启用表变了
    // 也不需要重注册；旧实现每步都 registerProvider 且不释放上一个，会持续累积。
    // 后装的技能由 skills/change 或开关路由触发 resample 进样本，不在这里重采：
    // 每次 refresh 都采一次会让并发采样互相覆盖，还会拖慢每一步。
    if (gates.has(agent)) return installations.get(agent)
    if (typeof agentCtx.plugin !== 'function') return

    try {
      // 先采样再装 provider：采样要读宿主目录，装好后宿主就会反过来调用本插件。
      // 采样是异步的，而 agent/created 必须同步返回，所以把 promise 存下来让 list()
      // 去等；注册英文 defer 到采样完成之后，否则采样这次收集会调到自己（等自己＝挂死）。
      const pending = sampleCatalog(agent)
      catalogWaiters.set(agent, pending)
      let fiber
      let cancelled = false
      const wrapped = () => {
        cancelled = true
        try {
          const disposed = fiber?.dispose?.()
          if (disposed !== null && disposed !== undefined && typeof disposed.then === 'function') disposed.catch(() => {})
        } catch { /* 已释放 */ }
      }
      gates.set(agent, wrapped)
      installed.add(agent)
      disposals.add(wrapped)

      const install = async () => {
        if (cancelled || closed) return false
        let registered = false
        let failed = false
        try {
          fiber = agentCtx.plugin({
            name: GATE_PROVIDER,
            inject: ['skills'],
            apply: (scoped) => {
              // 这个 scoped ctx 声明了 skills，读取才是合法的。
              const scopedSkills = scoped.skills
              if (closed || cancelled) return
              if (scopedSkills === null || scopedSkills === undefined || typeof scopedSkills.registerProvider !== 'function') return
              scoped.effect(() => {
                if (closed || cancelled) return
                let invalidate = () => {}
                const unregister = scopedSkills.registerProvider((control) => {
                  invalidate = () => {
                    try { control?.invalidate?.() } catch { /* 注册已释放 */ }
                  }
                  invalidators.add(invalidate)
                  return providerFor(agent)
                })
                registered = true
                return () => {
                  invalidators.delete(invalidate)
                  unregister()
                }
              }, 'dsh-note-it: gate provider')
            },
          })
          // plugin() 返回的 thenable 在加载完成时才 settle；不 await 的话，
          // apply 还没跑就检查 registered，正常门控会被误判失败并回滚。
          await fiber
        } catch (error) {
          // 加载失败（依赖未就绪、fiber 被 reject）也算失败：后面统一回滚，
          // 否则会留下一个「看起来装过」的占位，refresh 永远不会再试。
          failed = true
          log('门控注册失败：' + messageOf(error))
        }
        if (!registered || failed) {
          // 服务尚未就绪、或注册被宿主拒绝：撤掉占位，下一次 refresh 还能重试。
          // 留着占位会让这个 agent 永远「看起来装过」，开关继续空转。
          try { fiber?.dispose?.() } catch { /* 尚未建立 */ }
          gates.delete(agent)
          installations.delete(agent)
          installed.delete(agent)
          disposals.delete(wrapped)
          catalogWaiters.delete(agent)
          return false
        }
        // 首次采样失败也要装（旧样本可能还能遮蔽一部分），但立刻补采一次；
        // 否则这个会话要等到下一次 skills/change 或拨开关才可能恢复。
        if (sampleOk.get(agent) === false) void resample()
        return true
      }
      const installation = pending.then(install, install)
      installations.set(agent, installation)
      return installation
    } catch (error) {
      log('门控注册失败：' + messageOf(error))
      return undefined
    }
  }

  /**
   * 确保某个 agent 的门控在场。
   *
   * 注册要等采样完成（见 ensure），所以返回一个 promise：调用方可以不理会它，
   * 需要确定「已经装好」的地方（agent/created、开关后的补挂、测试）可以 await。
   * 已经装过的 agent 返回同一个安装 promise。
   *
   * @param {object} agent - 目标 agent。
   * @returns {Promise<void>|undefined} 安装完成的信号。
   */
  const refresh = (agent) => ensure(agent)

  /**
   * 重新采样每个已装门控的外部目录，然后让宿主丢掉缓存。
   *
   * 开关一次之后调用：禁用靠的是「同名条目覆盖」，覆盖的前提是这个名字在样本
   * 里。只采一次的话，宿主后来装上的技能永远进不了样本，开关对它们无效。
   *
   * 采样前后都撤一次宿主缓存：采样前不撤会命中旧目录（旧门控行还在，等于没
   * 重采）；采样请求带 noteItSample 标记，门控只对它让路且让宿主
   * 不缓存这次目录，其他并发读取仍按旧样本判定，不会把禁用技能临时放出去。
   * 采样后再撤一次，让下一次正常读取重新收集带门控的目录。
   *
   * 必须具名（不能用对象方法简写）：失败重试的定时器要在闭包里回调自己，
   * 方法名在函数体内不是可用的变量绑定。
   *
   * @returns {Promise<void>}
   */
  const resample = async () => {
    const dropCaches = () => {
      selfInvalidating += 1
      try {
        for (const invalidate of invalidators) {
          try { invalidate() } catch (error) { log('门控缓存失效失败：' + messageOf(error)) }
        }
      } finally {
        selfInvalidating -= 1
      }
    }
    dropCaches()
    const jobs = []
    for (const agent of installed) {
      const pending = sampleCatalog(agent)
      catalogWaiters.set(agent, pending)
      jobs.push(pending)
    }
    await Promise.all(jobs)
    // 同一轮里立即补采一次：多数失败只是宿主首次收集的瞬时问题，等 800ms
    // 定时器会让「发送」页在用户刚拨完开关时先看到一份 fail-open 的目录。
    const failedAgents = () => [...installed].filter((agent) => sampleOk.get(agent) === false)
    if (failedAgents().length > 0 && !closed) {
      const retryJobs = failedAgents().map((agent) => {
        const pending = sampleCatalog(agent)
        catalogWaiters.set(agent, pending)
        return pending
      })
      await Promise.all(retryJobs)
    }
    // 还失败就有限次后台重试；连续失败就停，等用户下一次操作或 skills/change。
    if (failedAgents().length > 0 && retriesLeft > 0 && retryTimer === null && !closed) {
      retriesLeft -= 1
      retryTimer = setTimeout(() => {
        retryTimer = null
        if (!closed) void resample()
      }, 800)
      retryTimer.unref?.()
    }
    dropCaches()
  }

  const invalidate = () => {
    for (const dispose of invalidators) {
      try { dispose() } catch (error) { log('门控缓存失效失败：' + messageOf(error)) }
    }
  }

  /** 是否正在发本门控自己的 skills/change（监听器应忽略这次自激）。 */
  const isSelfInvalidating = () => selfInvalidating > 0

  /**
   * 释放全部已注册的门控，插件卸载时调用。
   *
   * @returns {void}
   */
  const dispose = () => {
    closed = true
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    for (const release of disposals) {
      try { release() } catch { /* 忽略重复释放 */ }
    }
    disposals.clear()
    installed.clear()
  }

  return { refresh, resample, invalidate, isSelfInvalidating, dispose }
}

/**
 * 读一个可选服务，缺失时返回 undefined 而不是抛错。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {string} name - 服务名。
 * @returns {object|undefined} 服务。
 */
export function safeService(ctx, name) {
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/**
 * 取错误的可读信息。
 *
 * @param {unknown} error - 捕获值。
 * @returns {string} 文本。
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}