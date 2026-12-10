/**
 * The environments panel's copy, in both languages the product ships.
 *
 * ## Why this exists
 *
 * The panel's strings were hard-coded English. That is the one place in this
 * repository where a user-facing surface had no dictionary, and it showed: a
 * person running AI Shell in Chinese read `Credential rejected` and `Switch to
 * autonomousWrite?` beside a product where every other row was translated.
 *
 * ## Why zh is the source of truth
 *
 * `zh` defines the key set and `AishellPanelLocaleKey` is derived from it, so a
 * key added in `en` alone does not type — the framework's `LocaleNamespaceMap`
 * merge takes `zh`'s keys and `en` must satisfy them. The brand and llm packages
 * are laid out the same way, and this one matches them rather than inventing a
 * second convention.
 *
 * ## What is deliberately not here
 *
 * **Target labels, kinds and credential summaries are data, not copy.** A
 * target's `label` is what the person typed; a `kind` is the connector's own
 * identifier (`huaweicloud`, `kubernetes`) and is shown in the mono face as an
 * identifier. Translating either would be inventing a name for something the
 * person already named.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client/locales
 */

/** Dictionary namespace owned by this plugin. */
export const NS = 'aishell-connectors' as const

/** Simplified Chinese — the key-set source of truth. */
export const zh = {
  // ── Header ────────────────────────────────────────────────────────────────
  'panel.title': '环境',
  'panel.refresh': '刷新环境',
  'panel.loading': '正在读取环境',
  'panel.floating': '浮动',
  /** The right-sidebar tab's own title, and its guide card. */
  'panel.tabTitle': '环境',
  'panel.tabGuide': '本会话可以操作的系统，以及它是否能改动它们',
  'panel.working': '有操作正在进行',
  /** Under the expanded row's Permission line: why there is no switch here. */

  // ── The permission switch ─────────────────────────────────────────────────
  // Lowercase in English because the capsule is small; zh has no case, and the
  // two read as the same label rather than a sentence.
  'permission.readOnly': '只读',
  /**
   * The middle tier: writes are allowed, and each one is authorised first.
   *
   * **The names are one axis, not two.** All three answer the same question —
   * who decides a write goes through — and they differ only in the answer:
   * nobody (read-only), the person each time (approved write), the agent itself
   * (autonomous write). Naming the decision rather than the permission is what
   * keeps the two write tiers from reading as synonyms.
   */
  'permission.approvedWrite': '授权写',
  /** The right-hand tier: a write lands on the agent's own judgement. */
  'permission.autonomousWrite': '自主写',
  'permission.missing': '缺失',
  /**
   * The control's spoken name. `role="slider"` means a screen reader announces
   * the tier as a value, so this says which environment the value belongs to —
   * the rail is a list item, not a labelled field.
   */
  'permission.ariaMissing': '{target}：连接器未安装',
  /**
   * The hover text of the control, **per tier**.
   *
   * A title that listed all three was a sentence about the control rather than
   * about what the person is looking at: hovering a state should say what that
   * state does. The three are the consequences, in the same order the rail draws
   * them, so the answer matches the stop under the pointer.
   */
  'permission.title.readOnly': '只读：本会话对 `{target}` 的所有写操作都会被拒绝',
  'permission.title.approvedWrite': '授权写：每次写操作都会先弹卡片让你批准',
  'permission.title.autonomousWrite': '自主写：写操作直接生效，不再逐次确认',
  /** The label is the button: one press moves up a tier and wraps to the start. */
  /** The label is the button: one press moves up a tier and wraps to the start. */
  /** The group's spoken name: the three segments are its options. */
  'permission.group': '{target} 的权限：{mode}，可选只读、授权写、自主写',
  'permission.titleMissing': '连接器未安装',

  // ── The widening gate ─────────────────────────────────────────────────────
  /**
   * The dialog titles name the tier they move to, because the control has two
   * widening moves and they are not the same promise: one puts a person in front
   * of every write, the other stops doing that.
   */
  'gate.title.approvedWrite': '确认切换为授权写？',
  'gate.title.autonomousWrite': '确认切换为自主写？',
  /**
   * Why this reads as consequences rather than a warning tone.
   *
   * The person moved the handle; they already decided to widen. What they cannot
   * know without being told is *what that means* — so the sentence names what the
   * agent gains and the consequences that do not undo.
   *
   * **Both tiers name the same consequences, because both can produce them.** A
   * card in front of each write does not make a created resource cheaper or a
   * deleted one recoverable: the person may still approve a delete, and it still
   * cannot come back. What the middle tier changes is that each write is seen
   * before it happens, and the sentence says so without implying the risk is
   * gone.
   */
  'gate.description.confirm':
    '切换为授权写后，智能体可以直接变更 {target}。在执行非只读操作时，均会先向你请求授权，'
    + '包括但不限于：创建、修改和删除资源；变更安全组、网络与权限配置。'
    + '授权仅表示放行本次操作，不消除操作本身的后果：被删除的资源通常无法恢复，'
    + '创建的资源在销毁前可能持续计费。',
  'gate.description.autonomous':
    '切换为自主写后，智能体对 {target} 的写操作不再请求授权，将直接执行，'
    + '包括但不限于：创建、修改和删除资源；变更安全组、网络与权限配置，可能导致服务中断。'
    + '被删除的资源通常无法恢复，创建的资源在销毁前可能持续计费。',
  'gate.acknowledge': '我已了解上述影响，并愿意继续',
  /** The cancel label names the tier the control will go back to. */
  'gate.cancel': '取消',
  'gate.confirm': '切换',
  'gate.close': '关闭',

  // ── One row ───────────────────────────────────────────────────────────────
  'row.connectorMissing': '连接器未安装',
  'row.noCredential': '未配置凭证',
  'row.credentialRejected': '凭证被拒绝',
  'row.unverified': '尚未验证',
  /** Hover text on that badge, which is also the button that clears it. */
  'row.verifyHint': '点击检查这份凭证是否可用',
  /** How many machines a route passes through before it reaches this one. */
  'row.hopOne': '经 {count} 台中转',
  'row.hopMany': '经 {count} 台中转',
  /** The connector mark's spoken name: which connector, for which target, in what state. */
  'row.connectorMark': '{target}（{connector}）：{state}',
  'row.markUsable': '凭证可用',
  'row.markNeedsAttention': '凭证需要处理',
  /** The gear's spoken label: it leaves for the configuration page. */
  'row.configure': '配置 {target}',
  /** The gear's label while a tool call is using this target: it turns. */
  'row.configureBusy': '{target}：正在操作，点此查看配置',

  // ── The expanded body ─────────────────────────────────────────────────────

  // ── Footer and failure ────────────────────────────────────────────────────

  // ── The configuration page ────────────────────────────────────────────────
  'page.title': '环境',
  /*
   * **The lead answers "where am I", not "how does it work".** Write authority is
   * a property of a conversation, and a person who came to look up an environment
   * is not asking about it; the sentence that mentions it reads as an internal
   * aside. What is left says what the page holds and where a change to it takes
   * effect.
   */
  'page.lead': '这些是 AI Shell 能够操作的系统。点开一个，可以设置它的凭证、查看它能访问什么。',
  'page.empty':
    '还没有配置任何环境。会话可以通过提问来添加一个；或者在这里，'
    + '等它那一类连接器安装好之后由人来添加。',
  'page.connectors': '已安装的连接器',
  'page.connectorsEmpty': '还没有安装任何连接器。',
  'page.resourceOne': '{count} 个资源',
  'page.resourceMany': '{count} 个资源',
  /**
   * The visited-resources section and its one-sentence explanation.
   *
   * **"Visited", because the list is not a manifest.** It holds what an
   * enumeration returned, what a route filed when it was written, and what a
   * person added by hand — every resource AI Shell has learned of, not every
   * resource the system has. A name that said "all resources" would be a claim
   * the framework cannot make.
   */
  'page.visited': '已访问的资源',
  /**
   * **"Found", not "learned of".** The list is what an environment has reported
   * or a route mentioned; "AI Shell has learned of" describes the framework
   * doing the learning rather than what a person sees in the list. The empty
   * state names the action that fills it instead of the mechanism that would.
   */
  'page.visitedLead': '这个环境里已经找到的资源。连接时需要用到的凭证，可以在这里添加。',
  'page.visitedEmpty': '还没有找到资源。让 AI Shell 列一次这个环境里的资源，它们就会出现在这里。',
  'page.visitedForget': '忘记',
  'page.visitedObtain': '获取凭证',
  'page.resourceCredentialSet': '设置凭证',
  'page.resourceCredentialUpdate': '更新凭证',
  'page.resourceCredentialTitle': '{resource} 的凭证',
  'page.resourceCredentialSave': '保存',
  'page.resourceCredentialCancel': '取消',
  'page.forgetTitle': '忘记 {resource}？',
  'page.forgetCredential': '它已保存的凭证会被删除。',
  'page.forgetNoHops': '没有其它环境经由它连接，所以不影响任何现有的通路。',
  'page.forgetHops': '有 {count} 条通路经由它连接资源，这些通路会一并去掉：',
  'page.forgetHopLine': '{target} · {field} · {resource}',
  'page.forgetConfirm': '忘记',
  'page.forgetCancel': '保留',
  'page.forgetClose': '关闭',
  'page.forgetNothingOnSystem': '不会影响云上的任何资源。',
  'page.descriptionEdit': '编辑描述',
  'page.descriptionPlaceholder': '它与其他环境有什么不同。',
  'page.descriptionSave': '保存',
  'page.descriptionCancel': '取消',
  /**
   * What a connector lets you do, in the product's words.
   *
   * **`kind` and `protocol` are the framework's vocabulary**, printed as
   * `类别 huaweicloud` and `协议 ssh` they read as internal identifiers — because
   * they are. These three say the same thing in terms a person acts on: this one
   * becomes an environment, this one is a way in, this one speaks to a database.
   */
  'page.roleTarget': '可添加为环境',
  'page.roleTransport': '可作跳板',
  'page.roleSpeaks': '与 {protocol} 通信',
  'page.refresh': '刷新',
  /** The credential line, one per state. */
  'page.credentialVerified': '凭证可用',
  'page.credentialUnchecked': '凭证已保存',
  'page.credentialRejected': '凭证被拒绝',
  'page.credentialAbsent': '尚未配置凭证',
  /** Shown by the credential field list when the connector declared a form with no fields. */
  'page.credentialEmptyForm': '这个连接器声明的表单没有字段。',
  'page.connectorMissing': '连接器未安装',
  /** The credential capsule is a button on this page; this is what it says. */
  // ── The environment's settings, disclosed from its row ───────────────────
  'page.configure': '配置',
  'block.credentials': '凭证',
  'block.settings': '设置',
  'block.save': '保存',
  // ── The write authorisation card ─────────────────────────────────────────
  /** The refusal word on the card that authorises one write on a target. */
  'write.reject': '不执行',
  /** The JSON tree under a write card's sentence: its accessible name. */
  'write.arguments': '这次调用的参数',
  // ── The add form ──────────────────────────────────────────────────────────
  'add.open': '添加环境',
  'add.title': '添加环境',
  'add.label': '名称',
  'add.labelHint': '此环境的名称。创建后不可修改。',
  'add.kind': '连接器',
  'add.kindHint': '访问此环境所用的已安装连接器。',
  'add.description': '描述',
  'add.descriptionHint': '关于此环境的备注，可自行记录用途、负责人等信息。可选。',
  'add.submit': '添加',
  'add.cancel': '取消',
  'add.close': '关闭',
  'add.noConnector': '还没有可用于环境的连接器。先安装一个，再回来添加。',
  'add.labelTaken': '这个名称已经被用了。换一个名字，或者直接编辑已有的那一个。',
  'add.labelRequired': '请先填写名称。',
  'add.kindRequired': '请先选择一个连接器。',


  'footer.more': '还有 {count} 个',
  'footer.less': '收起',
  /** `code` names a transport failure the Host could not describe. */
  'error.noTransport': 'AI Shell 没有响应。刷新页面，或确认它还在运行。',
  'error.generic': '这次变更没有成功。',
} as const

/** English dictionary, mirroring {@link zh} key for key. */
export const en = {
  'panel.title': 'Environments',
  'panel.refresh': 'Refresh environments',
  'panel.loading': 'Loading environments',
  'panel.floating': 'floating',
  'panel.tabTitle': 'Environments',
  'panel.tabGuide': 'Systems this Session can operate, and whether it may change them',
  'panel.working': 'work in progress',

  /**
   * **Short, because it is drawn inside the control and shares that row with the
   * environment's name.** The full wording lives in the `permission.title.*`
   * sentences below, which are the hover text: a full phrase here took 185px of
   * the row and its width changed with every stop, so the row's other content
   * moved whenever the answer changed.
   */
  'permission.readOnly': 'Read',
  /** The middle tier: each write is authorised before it runs. */
  'permission.approvedWrite': 'Write',
  /** The right-hand tier: a write lands on the agent's own judgement. */
  'permission.autonomousWrite': 'Auto',
  'permission.missing': 'Missing',
  'permission.ariaMissing': '{target}: connector not installed',
  'permission.title.readOnly': 'read-only: every write to `{target}` is refused',
  'permission.title.approvedWrite': 'approved-write: each write asks you first',
  'permission.title.autonomousWrite': 'autonomous-write: writes land without asking again',
  'permission.group': 'Permission for {target}: {mode}. Read-only, approved-write or autonomous-write.',
  'permission.titleMissing': 'Connector not installed',

  'gate.title.approvedWrite': 'Switch to approved-write?',
  'gate.title.autonomousWrite': 'Switch to autonomous-write?',
  /**
   * **Both tiers name the same consequences, because both can produce them.** A
   * card in front of each write does not make a created resource cheaper or a
   * deleted one recoverable; it changes who sees the write before it happens.
   * Saying only "every write asks you first" read as though the risk were gone.
   */
  'gate.description.confirm':
    'With approved-write, the agent can change {target} directly. Every non-read-only operation asks '
    + 'for your authorisation first, including but not limited to: creating, modifying and deleting '
    + 'resources; changing security group, network and permission settings. Authorising an operation '
    + 'only releases that one operation; it does not remove its consequences: a deleted resource '
    + 'usually cannot be recovered, and a created resource may keep billing until it is destroyed.',
  'gate.description.autonomous':
    'With autonomous-write, the agent no longer asks for authorisation to write to {target}; the '
    + 'operations run directly, including but not limited to: creating, modifying and deleting '
    + 'resources; changing security group, network and permission settings, which may interrupt a '
    + 'running service. A deleted resource usually cannot be recovered, and a created resource may '
    + 'keep billing until it is destroyed.',
  'gate.acknowledge': 'I understand these consequences and want to continue',
  'gate.cancel': 'Cancel',
  'gate.confirm': 'Switch',
  'gate.close': 'Close',

  'row.connectorMissing': 'Connector not installed',
  'row.noCredential': 'No credential',
  'row.credentialRejected': 'Credential rejected',
  'row.unverified': 'Not verified',
  /** Hover text on that badge, which is also the button that clears it. */
  'row.verifyHint': 'Check whether this credential works',
  'row.hopOne': 'via {count} relay',
  'row.hopMany': 'via {count} relays',
  'row.connectorMark': '{target} ({connector}): {state}',
  'row.markUsable': 'credential usable',
  'row.markNeedsAttention': 'credential needs attention',
  'row.configure': 'Configure {target}',
  'row.configureBusy': '{target}: operating. Open its configuration.',



  'page.title': 'Environments',
  'page.lead': 'These are the systems this AI Shell can operate. Open one to set its credential and see what it can reach.',
  'page.empty':
    'No environment is configured yet. A conversation adds one by asking, or a person adds it '
    + 'here once a connector for its kind is installed.',
  'page.connectors': 'Installed connectors',
  'page.connectorsEmpty': 'No connector is installed yet.',
  'page.resourceOne': '{count} resource',
  'page.resourceMany': '{count} resources',
  /**
   * The visited-resources section and its one-sentence explanation.
   *
   * **"Visited", because the list is not a manifest.** It holds what an
   * enumeration returned, what a route filed when it was written, and what a
   * person added by hand — every resource AI Shell has learned of, not every
   * resource the system has. A name that said "all resources" would be a claim
   * the framework cannot make.
   */
  'page.visited': 'Visited resources',
  'page.visitedLead': 'What has been found inside this environment. Add a credential here for the ones that need one.',
  'page.visitedEmpty': 'Nothing found yet. Have AI Shell list what is in this environment and it will appear here.',
  'page.visitedForget': 'Forget',
  'page.visitedObtain': 'Get credential',
  'page.resourceCredentialSet': 'Set credential',
  'page.resourceCredentialUpdate': 'Update credential',
  'page.resourceCredentialTitle': 'Credential for {resource}',
  'page.resourceCredentialSave': 'Save',
  'page.resourceCredentialCancel': 'Cancel',
  'page.forgetTitle': 'Forget {resource}?',
  'page.forgetCredential': 'The credential filed for it is deleted.',
  'page.forgetNoHops': 'No other environment connects through it, so no existing path is affected.',
  'page.forgetHops': '{count} connection(s) reach a resource through it, and are removed too:',
  'page.forgetHopLine': '{target} · {field} · {resource}',
  'page.forgetConfirm': 'Forget',
  'page.forgetCancel': 'Keep',
  'page.forgetClose': 'Close',
  'page.forgetNothingOnSystem': 'Nothing on the system it names is affected.',
  'page.descriptionEdit': 'Edit description',
  'page.descriptionPlaceholder': 'What sets this environment apart.',
  'page.descriptionSave': 'Save',
  'page.descriptionCancel': 'Cancel',
  'page.roleTarget': 'add as an environment',
  'page.roleTransport': 'use as a hop',
  'page.roleSpeaks': 'speaks {protocol}',
  'page.refresh': 'Refresh',
  'page.credentialVerified': 'Credential works',
  'page.credentialUnchecked': 'Credential saved',
  'page.credentialRejected': 'Credential rejected',
  'page.credentialAbsent': 'No credential yet',
  'page.credentialEmptyForm': 'This connector declared a form with no fields.',
  'page.connectorMissing': 'Connector not installed',
  // ── The environment's settings, disclosed from its row ───────────────────
  'page.configure': 'Configure',
  'block.credentials': 'Credentials',
  'block.settings': 'Settings',
  'block.save': 'Save',
  'write.reject': 'Do not run it',
  'write.arguments': 'Arguments for this call',
  'add.open': 'Add environment',
  'add.title': 'Add environment',
  'add.label': 'Name',
  'add.labelHint': 'The name of this environment. Cannot be changed after creation.',
  'add.kind': 'Connector',
  'add.kindHint': 'The installed connector that reaches this environment.',
  'add.description': 'Description',
  'add.descriptionHint': 'A note about this environment — its purpose, owner, anything worth recording. Optional.',
  'add.submit': 'Add',
  'add.cancel': 'Cancel',
  'add.close': 'Close',
  'add.noConnector': 'No connector that can serve a target is installed. Install one, then come back.',
  'add.labelTaken': 'That name is taken. Choose another, or edit the existing one.',
  'add.labelRequired': 'A name is required.',
  'add.kindRequired': 'Choose a connector.',


  'footer.more': '{count} more',
  'footer.less': 'Show less',
  'error.noTransport': 'The AI Shell is not answering. Reload the page, or check that it is still running.',
  'error.generic': 'The change did not go through.',
} as const

/** Every key this namespace serves, derived from the Chinese dictionary. */
export type AishellPanelLocaleKey = keyof typeof zh

// Merge the namespace into the framework's LocaleNamespaceMap, so a slot's
// `PropsLocale<'aishell-connectors'>` types `t` and a typo in a key fails at
// compile time rather than rendering an empty string at runtime.
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'aishell-connectors': AishellPanelLocaleKey
  }
}