// v1.12.4-client: pad hoisted, lineHeight 22px, overflowWrap break-word
window.__ModuleLoader__.load({
	id: "dsh-memory-client",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let runtime_client = require("@deepseek-ai/dsh-client-store");
		// [memory-ops-toast] Toast 原语（holdMs 5000 + 默认 1000ms 淡出 = 6s）；旧宿主缺该基线模块时降级为无 Toast（不影响设置页）
		let primitives = null;
		try { primitives = require("@deepseek-ai/dsh-client-ui-primitives"); } catch (ePrim) { primitives = null; }

		// 设置命名空间（与宿主插件 installSettingsSection 注册的一致）
		const NS = "dsh-memory";

		// 行 store：镜像 settings 快照（由 apply 层 sync 写入）
		function createMemoryStore() {
			return runtime_client.defineStore({
				init: () => ({
					integrateEnabled: false,
					integrateDays: 7,
					monitorEnabled: true,
					// [CRA M1 修复 2026-11-05] `staleSessionDays` **不能删 UI**：审计证明它仍被子代理摘要通道
					//   真实读取（index.js#5969/#6025/#20219，当前 live 值=1 天）。删掉唯一 UI ⇒ 用户无法再从
					//   设置页调这个**仍生效**的参数。控件保留但改名为「子代理摘要回溯天数」（它的实际职责）。
					//   `staleAction`/`staleCount` 才是真死（后端无分支、恒 0），已删。
					staleSessionDays: 5,
					monitorSummary: "",
					revision: -1,
					status: "loading",
					// [2026-09-23] 编辑草稿：null=未编辑（跟随宿主值）；字符串=用户正在输入的中间态（允许空串）
					daysDraft: null,
					daysSaving: false,
					configError: "",
					// [4.5.46] 可选云端模型增强配置（全部默认全空/关闭，不绑定任何厂商，仅存 apiKeyEnv 环境变量名）
					semanticSearch: { enabled: false, protocol: "openai-compatible", endpoint: "", baseUrl: "", apiKeyEnv: "", model: "", extraBody: null, extraHeaders: null, sentenceLevel: false },
					reranker: { enabled: false, protocol: "openai-compatible", endpoint: "", baseUrl: "", apiKeyEnv: "", model: "", extraBody: null, extraHeaders: null, timeoutMs: 1800 },
					queryExpansion: { enabled: false, protocol: "openai-compatible", endpoint: "", baseUrl: "", apiKeyEnv: "", model: "", extraBody: null, extraHeaders: null },
					maintenanceLlm: { enabled: false, protocol: "openai-compatible", endpoint: "", baseUrl: "", apiKeyEnv: "", model: "", extraBody: null, extraHeaders: null },
					// [subagent-model 2026-12-19] 记忆插件子代理的独立模型路由；全空 = 跟随当前对话默认
					subagentModel: { provider: "", model: "", reasoningEffort: "" }
				}),
				actions: {
					// [2026-09-23] 草稿态 actions —— 输入期间只改草稿，不碰宿主值
					setDaysDraft: (d, text) => { d.daysDraft = text; d.configError = ""; },
					clearDaysDraft: (d) => { d.daysDraft = null; },
					setSaveState: (d, saving, error) => { d.daysSaving = !!saving; d.configError = error || ""; },
					sync: (d, next, revision) => {
						if (revision <= d.revision) return;
						// [2026-09-23] 宿主快照可能**不含**本命名空间的值（选项1后真值在我们的 .config.json 里）：
						//   原写法无条件写入 ⇒ undefined 覆盖 → 数字框被渲染成 "undefined"、再被浏览器 sanitize 成空串。
						if (typeof next.integrateEnabled === "boolean") d.integrateEnabled = next.integrateEnabled;
						if (typeof next.integrateDays === "number") d.integrateDays = next.integrateDays;
						if (typeof next.staleSessionDays === "number") d.staleSessionDays = next.staleSessionDays;   // [CRA M1]
						if (typeof next.monitorEnabled === "boolean") d.monitorEnabled = next.monitorEnabled;
						if (typeof next.monitorSummary === "string") d.monitorSummary = next.monitorSummary;
						if (next.semanticSearch && typeof next.semanticSearch === "object") d.semanticSearch = Object.assign({}, d.semanticSearch, next.semanticSearch);
						if (next.reranker && typeof next.reranker === "object") d.reranker = Object.assign({}, d.reranker, next.reranker);
						if (next.queryExpansion && typeof next.queryExpansion === "object") d.queryExpansion = Object.assign({}, d.queryExpansion, next.queryExpansion);
						if (next.maintenanceLlm && typeof next.maintenanceLlm === "object") d.maintenanceLlm = Object.assign({}, d.maintenanceLlm, next.maintenanceLlm);
						if (next.subagentModel && typeof next.subagentModel === "object") d.subagentModel = Object.assign({ provider: "", model: "", reasoningEffort: "" }, next.subagentModel);
						d.status = next.status || "ready";
						d.revision = revision;
					}
				}
			});
		}

		// [2026-09-23 dsh 升级适配] settingsScope 服务已被删除，改用 configForms
		const inject = ["slots", "configForms"];

		// [settings-note-stat 2026-11-07] 设置页「会话笔记未提炼」一行（CRA: docs/audit/settings-note-stat_CRA_2026-11-07.md）
		//   数据源 GET /dsh-memory/note-stat.json（host 侧极小端点 ~25ms/~100B；不用 stats.json：1.4s/461KB）。
		//   降级纪律：fetch 失败 / 3s 超时 / ok!==true / disabled:true / ready:false / 零值 ⇒ 整行不渲染（绝不显示 undefined/报错）。
		function noteStatFmt(n) { try { return Number(n).toLocaleString("zh-CN"); } catch (e) { return String(n); } }
		function NoteStatRow(props) {
			const p = props || {};
			const [txt, setTxt] = react.useState("");
			react.useEffect(() => {
				let alive = true;
				const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
				const timer = setTimeout(() => { try { ctrl && ctrl.abort(); } catch (e) { /* 忽略 */ } }, 3000);
				try {
					fetch("/dsh-memory/note-stat.json", { cache: "no-store", signal: ctrl ? ctrl.signal : undefined })
						.then((r) => (r && r.ok ? r.json() : null))
						.then((j) => {
							if (!alive || !j || j.ok !== true || j.disabled === true || j.ready === false) return;
							const n = Number(j.topics), m = Number(j.sentences);
							if (!Number.isFinite(n) || !Number.isFinite(m)) return;
							if (n <= 0 && m <= 0) return;
							setTxt(noteStatFmt(n) + " 个主题 / " + noteStatFmt(m) + " 句");
						})
						.catch(() => { /* 静默：旧版桌面端/无 webServer/网络错误一律隐藏 */ })
						.finally(() => { try { clearTimeout(timer); } catch (e) { /* 忽略 */ } });
				} catch (e) { try { clearTimeout(timer); } catch (e2) { /* 忽略 */ } }
				return () => { alive = false; try { clearTimeout(timer); } catch (e) { /* 忽略 */ } try { ctrl && ctrl.abort(); } catch (e) { /* 忽略 */ } };
			}, []);
			if (!txt) return null;
			return react.createElement("div", { style: p.rowStyle },
				react.createElement("div", { style: p.labelStyle }, "会话笔记未提炼"),
				react.createElement("div", { style: p.descStyle }, txt)
			);
		}


		// [4.5.47] 引导式云端配置卡片：让人看 UI 就知道「有什么用 / 怎么配」
		//   结构：① 序号+标题+状态徽标 ② 一句话作用 ③ 具体例子 ④ 代价提示
		//        ⑤ 三步配置（带序号的小提示）⑥ 输入框（标签说清填什么）⑦ 保存+测试
		function CloudCard(props) {
			const { guide: g, value: rawValue, onField, onSave, onTest, feedback, descStyle, credSet, hostAiReady } = props;
			// [4.5.53] 把外部查询到的凭据状态并入 value（v.__credSet 由父组件探测后注入）
			const v = Object.assign({}, rawValue || {}, { __credSet: credSet === true, __hostAiReady: hostAiReady === true });
			const [showSteps, setShowSteps] = react.useState(false);
			const on = !!(v && v.enabled);
			// [4.5.53 修] 状态徽标判据错误，两处都错：
			//   ① ①② 语义检索/精排：旧判据只看 endpoint+model，**完全没查 Key 是否已存**
			//      ⇒ 用户已把 Key 存进 DSH 凭据库（实测 set:true），面板仍显示「⚠️ 未设置」。
			//   ② ③④ 零命中改写/维护模型：它们是 hostAi 型，**复用 DSH 已配的 DeepSeek 凭据**，
			//      本就没有 endpoint/model 可填 ⇒ 旧判据恒为 false ⇒ 误报「还缺配置」。
			//   新判据分两类：
			//     hostAi（③④）      ⇒ 有 getHostAiReady 结果就够（不需要 endpoint/model）
			//     自填接口（①②）    ⇒ endpoint/baseUrl + model 齐全，且 Key 已存
			const isHostAi = g && g.hostAi === true;
			const credReady = v && v.__credSet === true;
			const selfReady = !!(v && (v.endpoint || v.baseUrl) && v.model);
			const configured = isHostAi ? (v && v.__hostAiReady === true) : (selfReady && credReady);
			const badgeText = !on ? "未启用" : (configured ? "已启用" : (isHostAi ? "待确认" : "还缺配置"));
			const badgeColor = !on ? "var(--dsw-alias-label-tertiary)"
				: (configured ? "var(--dsw-alias-state-success-primary, #16a34a)" : "var(--dsw-alias-state-warning-primary, #d97706)");

			const inputStyle = {
				flex: 1, minWidth: "0", height: "30px",
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "6px",
				background: "var(--dsw-alias-bg-base, transparent)", color: "var(--dsw-alias-label-primary)",
				padding: "0 8px", fontSize: "12px", fontFamily: "inherit"
			};
			const btnStyle = {
				height: "28px", padding: "0 12px", borderRadius: "6px",
				border: "1px solid var(--dsw-alias-border-l2)",
				background: "var(--dsw-alias-bg-module-platform)",
				color: "var(--dsw-alias-label-primary)", fontSize: "12px", cursor: "pointer"
			};
			const labelCell = (text, hint) => react.createElement("div", {
				style: { width: "96px", flexShrink: 0, fontSize: "12px", lineHeight: "16px" }
			},
				react.createElement("div", { style: { color: "var(--dsw-alias-label-primary)" } }, text),
				hint ? react.createElement("div", { style: { color: "var(--dsw-alias-label-tertiary)", fontSize: "10.5px" } }, hint) : null
			);
			const field = (lbl, hint, ctrl) => react.createElement("div", {
				style: { display: "flex", alignItems: "center", gap: "8px" }
			}, labelCell(lbl, hint), ctrl);

			return react.createElement("div", {
				style: {
					border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "10px",
					background: "var(--dsw-alias-bg-module-platform)",
					padding: "14px 16px", display: "flex", flexDirection: "column", gap: "10px",
					// 已启用时左边加一条绿边，扫一眼就知道哪几项生效了
					borderLeft: on ? "3px solid var(--dsw-alias-state-success-primary, #16a34a)" : "1px solid var(--dsw-alias-border-l2)"
				}
			},
				// ① 标题行
				react.createElement("div", { style: { display: "flex", alignItems: "flex-start", gap: "8px" } },
					react.createElement("span", { style: { fontSize: "12px", color: "var(--dsw-alias-label-tertiary)", flexShrink: 0, lineHeight: "20px" } }, g.no || ""),
					react.createElement("div", { style: { flex: 1, minWidth: 0 } },
						react.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
							react.createElement("span", { style: { fontSize: "14px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, g.title),
							react.createElement("span", {
								style: { fontSize: "11px", padding: "1px 8px", borderRadius: "9px", border: "1px solid currentColor", color: badgeColor, whiteSpace: "nowrap" }
							}, badgeText)
						),
						// ② 一句话作用
						react.createElement("div", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary))", lineHeight: "18px", marginTop: "2px" } }, g.what),
						// ③ 具体例子
						g.example ? react.createElement("div", { style: { fontSize: "11.5px", color: "var(--dsw-alias-label-tertiary)", lineHeight: "17px", marginTop: "1px" } }, "例：" + g.example) : null,
						// ④ 代价提示
						g.cost ? react.createElement("div", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", lineHeight: "16px", marginTop: "3px", opacity: 0.85 } }, "需要：" + g.cost) : null
					),
					// 总开关
					react.createElement("div", { style: { display: "flex", flexDirection: "column", alignItems: "center", gap: "2px", flexShrink: 0 } },
						react.createElement("input", {
							type: "checkbox", checked: on, title: on ? "已启用，取消勾选即关闭" : "勾选启用",
							style: { width: "18px", height: "18px", cursor: "pointer" },
							onChange: (e) => onField("enabled", e.target.checked)
						}),
						react.createElement("span", { style: { fontSize: "10px", color: "var(--dsw-alias-label-tertiary)" } }, on ? "已开" : "关闭")
					)
				),
				// ⑤ 配置区：hostAi 型（复用 DSH 原生 DeepSeek）只给开关，不要求填任何东西
				g.hostAi
					? react.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
						// 凭据状态提示（模拟：有 DEEPSEEK_API_KEY 就能用）
						react.createElement("div", {
							style: { fontSize: "11.5px", lineHeight: "18px", padding: "8px 10px", borderRadius: "8px",
								background: "var(--dsw-alias-bg-base, transparent)",
								border: "1px dashed var(--dsw-alias-border-l2)",
								color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary))" }
						},
							"无需单独配置：直接复用你在 DSH 里已配好的 DeepSeek 凭据（官方接口），勾选开关即生效。",
							react.createElement("br", null),
							"若未生效，说明 DSH 侧还没配 DeepSeek Key —— 去「设置 → 模型」配一次即可，此处不用重复填。"
						),
						react.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
							react.createElement("button", { type: "button", style: btnStyle, onClick: onSave }, "保存"),
							react.createElement("button", { type: "button", style: btnStyle, onClick: onTest }, "测试连通性"),
							feedback ? react.createElement("span", { style: Object.assign({}, descStyle, { fontSize: "11.5px" }) }, feedback) : null
						)
					)
					: react.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "7px", marginTop: "2px" } },
						// ⑤'-1 三步配置提示（仅自填接口型需要）
						(g.steps && g.steps.length) ? react.createElement("div", null,
							react.createElement("span", {
								style: { fontSize: "11.5px", color: "var(--dsw-alias-link, #3b82f6)", cursor: "pointer", userSelect: "none" },
								onClick: () => setShowSteps(!showSteps)
							}, showSteps ? "配置步骤 ▲" : "不知道怎么配？点这里看 3 步 →"),
							showSteps ? react.createElement("ol", {
								style: { margin: "6px 0 0", paddingLeft: "18px", fontSize: "11.5px", color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary))", lineHeight: "19px" }
							}, g.steps.map((s, i) => react.createElement("li", { key: i, style: { marginBottom: "2px" } }, s))) : null
						) : null,
						field("服务地址", "完整 URL", react.createElement("input", {
							type: "text", value: String(v.endpoint || v.baseUrl || ""),
							placeholder: "https://your-provider.example.com" + (g.epHint || "/v1/..."),
							style: inputStyle,
							onChange: (e) => onField("endpoint", e.target.value)
						})),
						field("API Key", "直接填，自动存", react.createElement("input", {
							type: "password", value: String(v.__apiKeyDraft || ""),
							placeholder: "直接粘贴 Key（自动存入 DSH 凭据库，不会写进 .config.json）",
							autoComplete: "off", spellCheck: false,
							style: inputStyle,
							onChange: (e) => onField("__apiKeyDraft", e.target.value)
						})),
						// 凭据状态（只报"有没有"，绝不回显 Key）
						v.apiKeyEnv ? react.createElement("div", {
							style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", paddingLeft: "104px" }
						}, "已保存在 DSH 凭据库：", v.apiKeyEnv, " ——", (v.__credSet ? " ✅ 已设置" : " ⚠️ 未设置")) : null,
						field("模型名", "服务商给的", react.createElement("input", {
							type: "text", value: String(v.model || ""),
							placeholder: g.modelHint || "模型名",
							style: inputStyle,
							onChange: (e) => onField("model", e.target.value)
						})),
						// 操作行
						react.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginTop: "2px" } },
							react.createElement("button", { type: "button", style: btnStyle, onClick: onSave }, "保存"),
							react.createElement("button", { type: "button", style: btnStyle, onClick: onTest }, "测试连通性"),
							feedback ? react.createElement("span", { style: Object.assign({}, descStyle, { fontSize: "11.5px" }) }, feedback) : null
						)
					)
			);
		}

		// [4.5.46] 可选云端模型增强配置区（Embedding / Reranker / 零命中改写 / 独立维护模型）
		//   安全硬约束：绝不提供明文 API Key 输入框，只配置环境变量名 apiKeyEnv；所有能力默认关闭、超时降级本地。
		function CloudAiSettingsSection(props) {
			const { useStore, setConfigField, rowStyle, labelStyle, descStyle } = props;
			const semanticSearch = useStore((s) => s.semanticSearch) || {};
			const reranker = useStore((s) => s.reranker) || {};
			const queryExpansion = useStore((s) => s.queryExpansion) || {};
			const maintenanceLlm = useStore((s) => s.maintenanceLlm) || {};
			// [4.5.47] 默认**展开**：用户诉求是"要能配向量模型"，藏在折叠区等于没做（用户 11-29 明确批评）
			const [open, setOpen] = react.useState(props && props.defaultOpen === true);
			const [drafts, setDrafts] = react.useState({});
			const [feedback, setFeedback] = react.useState({});
			// [4.5.53 修] 凭据状态缓存：{ [sectionKey]: true/false }
			//   旧代码里 CloudCard 读 `v.__credSet`，但**从来没有任何地方赋值**
			//   ⇒ 即使 Key 已在 DSH 凭据库里，面板也恒显示「⚠️ 未设置」。
			//   现在展开时向 /dsh-memory/credential 逐个查询（只读，不回传 Key 值）。
			const [credSet, setCredSet] = react.useState({});
			react.useEffect(() => {
				if (!open) return;
				let alive = true;
				const probe = (key, name) => {
					if (!name) return Promise.resolve();
					return fetch("/dsh-memory/credential?name=" + encodeURIComponent(name), { cache: "no-store" })
						.then((r) => (r && r.ok ? r.json() : null))
						.then((j) => {
							if (!alive || !j || !j.status) return;
							setCredSet((prev) => Object.assign({}, prev, { [key]: j.status.set === true }));
						})
						.catch(() => { /* 静默：查不到就按未设置显示 */ });
				};
				probe("semanticSearch", semanticSearch.apiKeyEnv);
				probe("reranker", reranker.apiKeyEnv);
				// [4.5.53] ③④（hostAi 型）复用 DSH 已配的 DeepSeek 凭据，探测该凭据是否存在。
				//   存在的判据：credentialRef（默认 DEEPSEEK_API_KEY）能 resolve 到值。
				fetch("/dsh-memory/credential?name=" + encodeURIComponent("DEEPSEEK_API_KEY"), { cache: "no-store" })
					.then((r) => (r && r.ok ? r.json() : null))
					.then((j) => {
						if (!alive || !j || !j.status) return;
						const okHost = j.status.set === true;
						setCredSet((prev) => Object.assign({}, prev, { __hostAi: okHost }));
					})
					.catch(() => { /* 静默 */ });
				return () => { alive = false; };
			}, [open, semanticSearch.apiKeyEnv, reranker.apiKeyEnv]);

			const textInputStyle = {
				flex: 1, minWidth: "140px", height: "30px",
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "6px",
				background: "var(--dsw-alias-bg-module-platform)", color: "var(--dsw-alias-label-primary)",
				padding: "0 8px", fontSize: "12px", fontFamily: "inherit"
			};
			const btnStyle = {
				height: "28px", padding: "0 10px", borderRadius: "6px",
				border: "1px solid var(--dsw-alias-border-l2)",
				background: "var(--dsw-alias-bg-module-platform)",
				color: "var(--dsw-alias-label-primary)", fontSize: "12px", cursor: "pointer"
			};
			const cardStyle = {
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "8px",
				padding: "10px 12px", marginBottom: "8px", display: "flex", flexDirection: "column", gap: "8px"
			};
			const fieldRow = (lbl, ctrl) => react.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
				react.createElement("span", { style: { width: "92px", flexShrink: 0, fontSize: "12px", color: "var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary))" } }, lbl),
				ctrl
			);

			const curOf = (key, liveObj) => Object.assign({}, liveObj, drafts[key] || {});
			const setDraftField = (key, field, val) => {
				setDrafts((prev) => {
					const next = Object.assign({}, prev);
					next[key] = Object.assign({}, prev[key] || {}, { [field]: val });
					return next;
				});
			};
			// [4.5.49 修 P0 事故] 用户原话（2026-11-29，逐字）：
			//   「你自己的代码导致我的 DEEPSEEK_API_KEY 这个 key 被覆盖了你不知道吗？」
			//   「我觉得应该是单独新增变量啊，给我们的记忆插件专用，怎么能覆盖用户的？」
			//
			// 事故根因（已核实）：旧代码 `credName = payload.apiKeyEnv || "DEEPSEEK_API_KEY"`
			//   ⇒ 用户为 ①embedding 填千问云 Key 时，因为残留/默认名字是 DEEPSEEK_API_KEY，
			//     就把千问云 Key 写进了这个**用户原有的 DeepSeek Key 槽位**，
			//     导致 ③④（打 api.deepseek.com）全 401。
			//   证据：.credentials.yaml.bak-local-llm-20261121 里 DEEPSEEK_API_KEY = sk-343a5…（35 字符）
			//         2026-11-29 变成 sk-ws-H…（116 字符，千问云）。
			//
			// 修法（用户口径「名字全由插件自动决定」）：
			//   凭据名一律由插件按 **能力 + 服务商域名** 自动生成，形如
			//     DSH_MEMORY_<ABILITY>_<VENDOR>_API_KEY
			//   绝不使用 DEEPSEEK_API_KEY / CMD_API_KEY 等用户已有名字，
			//   也绝不覆盖任何已存在的凭据（服务端写入前也做了二道校验）。
			const ABILITY_TAG = { semanticSearch: "EMBEDDING", reranker: "RERANK", queryExpansion: "LLM", maintenanceLlm: "LLM" };
			const VENDOR_HINT = [
				[/qianwen|dashscope|aliyun|maas\./i, "DASHSCOPE"],
				[/siliconflow/i, "SILICONFLOW"],
				[/jina/i, "JINA"],
				[/cohere/i, "COHERE"],
				[/openai/i, "OPENAI"],
				[/deepseek/i, "DEEPSEEK"],
				[/volc|doubao|ark\./i, "VOLCENGINE"],
				[/bigmodel|zhipu/i, "ZHIPU"],
				[/baidu|qianfan/i, "QIANFAN"],
			];
			const autoCredName = (sectionKey, cfgObj) => {
				const ability = ABILITY_TAG[sectionKey] || "CLOUD";
				const endpoint = String((cfgObj && (cfgObj.endpoint || cfgObj.baseUrl)) || "");
				let vendor = "";
				for (const [re, tag] of VENDOR_HINT) { if (re.test(endpoint)) { vendor = tag; break; } }
				if (!vendor) {
					// 从域名推：https://api.foo.com/v1 → FOO
					const m = endpoint.match(/^https?:\/\/(?:[^@]*@)?([^/:\s]+)/i);
					if (m) {
						const parts = m[1].toLowerCase().split(".");
						const skip = new Set(["api", "www", "com", "cn", "net", "org", "io", "ai", "v1", "v2"]);
						const cand = parts.find((p) => p && !skip.has(p)) || "";
						if (cand) vendor = cand.replace(/[^a-z0-9]/g, "").toUpperCase().slice(0, 16);
					}
				}
				if (!vendor) vendor = "CLOUD";
				const base = "DSH_MEMORY_" + ability + "_" + vendor + "_API_KEY";
				// 末道保险：绝不允许落到用户已有名字上
				const FORBIDDEN = /^(DEEPSEEK|CMD|OPENCODE_GO|XIAOMI|OLLAMA_LOCAL|STRATA_LOCAL|DEEPSEEK_192)_API_KEY$/i;
				return FORBIDDEN.test(base) ? "DSH_MEMORY_" + ability + "_API_KEY" : base;
			};
			// [4.5.49 修 P0 事故] 用户原话（2026-11-29，逐字）：
			//   「是要 key，然后我们自动去设置系统参数呢」+「名字全由插件自动决定」
			//   ⇒ 保存时：① 若用户填了 Key 草稿，先 POST /dsh-memory/credential 落到 DSH 凭据库
			//             ② 再把该键名（apiKeyEnv，插件自动生成）与其余配置一起写进 .config.json
			//   Key 本身**绝不**进 .config.json、回显、或 console。
			const saveSection = (key, liveObj) => {
				const payload = curOf(key, liveObj);
				const draftKey = String(payload.__apiKeyDraft || "").trim();
				// 名字总是插件自动生成（覆盖用户手填的 apiKeyEnv，避免撞已有凭据）
				const credName = autoCredName(key, payload);

				// 1) 先写凭据（仅当用户本次填了 Key）
				const writeCred = draftKey
					? fetch("/dsh-memory/credential", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ name: credName, value: draftKey, auto: true })
					}).then((r) => r.json()).catch(() => ({ ok: false, error: "凭据写入请求失败" }))
					: Promise.resolve({ ok: true, skipped: true });

				setFeedback((prev) => Object.assign({}, prev, { [key]: draftKey ? "保存 Key 中…" : "保存中…" }));
				writeCred.then((cr) => {
					if (draftKey && !(cr && cr.ok)) {
						const why = (cr && cr.error) || "";
						setFeedback((prev) => Object.assign({}, prev, { [key]: "❌ Key 写入失败：" + why }));
						return null;
					}
					// 2) 再存配置（剥掉草稿字段，避免写进 .config.json）
					const clean2 = Object.assign({}, payload);
					delete clean2.__apiKeyDraft;
					delete clean2.__credSet;
					clean2.apiKeyEnv = credName;
					return Promise.resolve(setConfigField(key, clean2)).then((r) => {
						if (r && r.ok === true) {
							setDrafts((prev) => { const n = Object.assign({}, prev); delete n[key]; return n; });
							setFeedback((prev) => Object.assign({}, prev, {
								[key]: draftKey ? "✅ Key 已存入 DSH 凭据库（" + credName + "）+ 配置已保存" : "✅ 已保存（热生效）",
							}));
						} else {
							setFeedback((prev) => Object.assign({}, prev, { [key]: "❌ 保存失败：" + ((r && r.error) || "") }));
						}
					});
				}).catch(() => setFeedback((prev) => Object.assign({}, prev, { [key]: "❌ 保存异常" })));
			};
			const testSection = (key, kind, liveObj) => {
				const cfg = curOf(key, liveObj);
				setFeedback((prev) => Object.assign({}, prev, { [key]: "探活中…" }));
				fetch("/dsh-memory/cloud-test", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ kind: kind, cfg: cfg })
				}).then((r) => r.json()).then((j) => {
					if (j && j.ok) setFeedback((prev) => Object.assign({}, prev, { [key]: "✅ " + (j.message || "连通正常") + "（" + (j.latencyMs || 0) + "ms）" }));
					else setFeedback((prev) => Object.assign({}, prev, { [key]: "⚠️ " + ((j && j.message) || "连通失败") + (j && j.hasEnvKey === false ? "（环境变量未设置）" : "") }));
				}).catch(() => setFeedback((prev) => Object.assign({}, prev, { [key]: "⚠️ 探活请求失败" })));
			};

			// [4.5.47] 每项的「人话说明」：标题/作用/例子/代价/配置三步。
			//   设计目标（用户 11-29 原话）："让用户看 ui 就能知道用处和怎么配置"
			//   ⇒ 不写协议术语，写「它能帮你干什么」+「一个具体例子」+「怎么填」。
			const GUIDE = {
				semanticSearch: {
					no: "①",
					title: "语义检索",
					what: "让「说法不同但意思相近」的内容也能搜到",
					example: "搜「钱的问题」也能命中「预算」「成本」类主题",
					cost: "需要 1 个 embedding（向量）模型",
					steps: [
						"填入服务商的「向量接口」地址（填到 /v1 这类基地址会自动补 /embeddings，填完整端点也认）",
						"直接把 API Key 粘进来（保存时自动写入 DSH 凭据库，不会存进明文配置）",
						"填入模型名 → 点「保存」→ 点「测试连通性」验证",
					],
					epHint: "/v1 或完整路径",
					modelHint: "如 text-embedding-3-small",
					supportsOllama: true,
				},
				reranker: {
					no: "②",
					title: "精排",
					what: "把已经找到的结果「重新排个序」，最相关的排最前",
					example: "找到 15 条相关主题 → 精排把最贴题的 2 条顶到第一屏",
					cost: "需要 1 个 rerank（重排）模型 · 每次都多一次请求",
					steps: [
						"填入服务商的「重排接口」地址（通常以 /rerank 结尾）",
						"填入存放 Key 的环境变量名",
						"填入重排模型名 → 保存 → 测试",
					],
					epHint: "…/v1/rerank",
					modelHint: "如 bge-reranker-v2-m3",
				},
				queryExpansion: {
					no: "③",
					title: "零命中改写",
					what: "搜不到结果时，让 AI 换个说法再搜一次",
					example: "搜「上传失败」没结果 → 自动改写成「推送 报错 500」重搜",
					cost: "约 100~400 tokens/次 · 只在完全搜不到时才调用（平时零开销）",
					// [4.5.47] 用户口径「只给开启和关闭的选择」：这两项走 DSH 原生 DeepSeek，
					//   复用 DSH 已配好的凭据，**不需要**填 endpoint / Key / 模型名。
					hostAi: true,
				},
				maintenanceLlm: {
					no: "④",
					title: "后台维护模型",
					what: "dream 整合时判断「新旧结论是不是同一件事」",
					example: "「端口从 8080 改到 9090」→ 判为新旧替代，自动合并",
					cost: "约 100~400 tokens/次 · 纯后台，不影响对话速度",
					hostAi: true,
				},
			};

			const renderCard = (key, kind, liveObj) => {
				const g = GUIDE[key] || {};
				const v = curOf(key, liveObj);
				return react.createElement(CloudCard, {
					key: key, guide: g, value: v, kind: kind, descStyle: descStyle,
					// [4.5.53] 把查询到的凭据状态注入（CloudCard 读 v.__credSet）
					credSet: credSet[key] === true,
					hostAiReady: credSet.__hostAi === true,
					onField: (f, val) => setDraftField(key, f, val),
					onSave: () => saveSection(key, liveObj),
					onTest: () => testSection(key, kind, liveObj),
					feedback: feedback[key],
				});
			};

			const enabledCnt = [semanticSearch, reranker, queryExpansion, maintenanceLlm].filter((x) => x && x.enabled).length;
			// [4.5.53] 删掉未使用的 badge(v) 函数——它是旧判据（只看 endpoint+model，不查 Key），
			//   且全文件**从未被调用**（卡片状态已由 CloudCard 内的 badgeText 负责）。
			//   留着会误导后续维护者以为某处还在用旧判据。
			// [4.5.47] 双列网格：面板横向空间比设置页宽，单列会留大片空白（用户批评"丑"）
			const gridStyle = {
				marginTop: "12px", display: "grid", gap: "10px",
				gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", alignItems: "start"
			};
			return react.createElement("div", { style: { padding: "14px 0 4px" } },
				react.createElement("div", {
					style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", cursor: "pointer" },
					onClick: () => setOpen(!open)
				},
					react.createElement("div", { style: { flex: 1, minWidth: 0 } },
						react.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
							react.createElement("span", { style: { color: "var(--dsw-alias-label-primary)", fontSize: "14px", fontWeight: 600, lineHeight: "22px" } }, "云端模型增强"),
							react.createElement("span", {
								style: { fontSize: "11px", padding: "1px 8px", borderRadius: "9px",
									border: "1px solid var(--dsw-alias-border-l2)",
									color: enabledCnt ? "var(--dsw-alias-state-success-primary, #16a34a)" : "var(--dsw-alias-label-tertiary)" }
							}, "已开 " + enabledCnt + "/4")
						),
						react.createElement("div", { style: descStyle }, "这 4 项都是可选增强：配了就多一层能力，不配也完全不影响记忆功能（检索/整合/提醒照常跑）。全部默认关闭，只填环境变量名，不用明文 Key。")
					),
					react.createElement("span", { style: { fontSize: "12px", color: "var(--dsw-alias-label-tertiary)", whiteSpace: "nowrap" } }, open ? "收起 ▲" : "展开 ▼")
				),
				open ? react.createElement("div", { style: gridStyle },
					renderCard("semanticSearch", "embedding", semanticSearch),
					renderCard("reranker", "rerank", reranker),
					renderCard("queryExpansion", "expansion", queryExpansion),
					renderCard("maintenanceLlm", "maintenance", maintenanceLlm)
				) : null
			);
		}

		// [4.5.46] 左侧主面板「记忆」（方案 A：ctx.slots main + sidebar.panellist；照抄 DSH app.asar Plugins/TaskManager 范本）
		const PANEL_ID = "dsh-memory-panel";
		// [4.5.47] 面板重排版：原来只是把设置页那一行原样塞进 padding 容器（用户评"丑"）。
		//   现在改为独立工作台：页面标题 → 状态总览条 → 分区（基础设置 / 云端增强 / 统计与消耗）→ 每区独立卡片。
		function MemorySidebarPanel(props) {
			const { useStore } = props;
			// 状态总览用的实时值（失败静默，面板不能因为取不到数就白屏）
			const [live, setLive] = react.useState(null);
			react.useEffect(() => {
				let cancelled = false;
				fetch("/dsh-memory/stats.json", { cache: "no-store" })
					.then((r) => (r.ok ? r.json() : null))
					.then((j) => { if (!cancelled && j) setLive(j); })
					.catch(() => { /* 静默 */ });
				return () => { cancelled = true; };
			}, []);

			const semanticSearch = useStore((s) => s.semanticSearch) || {};
			const reranker = useStore((s) => s.reranker) || {};
			const queryExpansion = useStore((s) => s.queryExpansion) || {};
			const maintenanceLlm = useStore((s) => s.maintenanceLlm) || {};
			const topicDbOn = useStore((s) => s.memoryTopicDbEnabled);
			const monitorOn = useStore((s) => s.monitorEnabled);

			const pageStyle = { padding: "24px 28px 40px", overflowY: "auto", height: "100%", boxSizing: "border-box" };
			const sectionStyle = { marginTop: "22px" };
			const sectionHeadStyle = { color: "var(--dsw-alias-label-primary)", fontSize: "14px", fontWeight: 600, lineHeight: "22px", marginBottom: "2px" };
			const sectionDescStyle = { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", lineHeight: "18px", marginBottom: "10px" };
			const cardBoxStyle = {
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "10px",
				background: "var(--dsw-alias-bg-module-platform)", padding: "4px 16px"
			};

			// 状态总览：一行小徽标，让人 1 秒看清"哪些开了"
			const stat = (label, on, text) => react.createElement("div", {
				key: label,
				style: { display: "flex", alignItems: "center", gap: "6px", fontSize: "12px",
					padding: "4px 10px", borderRadius: "10px", border: "1px solid var(--dsw-alias-border-l2)",
					color: on ? "var(--dsw-alias-state-success-primary, #16a34a)" : "var(--dsw-alias-label-tertiary)" }
			},
				react.createElement("span", { style: { width: "6px", height: "6px", borderRadius: "3px", background: "currentColor", flexShrink: 0 } }),
				react.createElement("span", null, label + (text ? " " + text : ""))
			);
			const cloudOn = [semanticSearch, reranker, queryExpansion, maintenanceLlm].filter((x) => x && x.enabled).length;
			const topics = (live && (live.topics || (live.counts && live.counts.topics))) || null;
			const sentences = (live && (live.sentences || (live.counts && live.counts.sentences))) || null;

			const Section = (title, desc, children) => react.createElement("div", { style: sectionStyle },
				react.createElement("div", { style: sectionHeadStyle }, title),
				desc ? react.createElement("div", { style: sectionDescStyle }, desc) : null,
				children
			);

			return react.createElement("div", { style: pageStyle },
				// ── 页头 ──
				react.createElement("div", { style: { display: "flex", alignItems: "baseline", gap: "10px", flexWrap: "wrap" } },
					react.createElement("div", { style: { color: "var(--dsw-alias-label-primary)", fontSize: "19px", fontWeight: 700, lineHeight: "28px" } }, "记忆"),
					react.createElement("div", { style: { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px" } }, "dsh-memory · 主题库 / 检索 / 整合 / 消耗")
				),
				// ── 状态总览 ──
				react.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "12px" } },
					stat("主题库", !!topicDbOn, topics != null ? "· " + topics + " 主题" + (sentences != null ? " / " + sentences + " 句" : "") : ""),
					stat("使用监控", !!monitorOn, ""),
					stat("云端增强", cloudOn > 0, "· " + cloudOn + "/4")
				),
				// ── 基础设置（整合节奏 / 监控 / 统计入口 + 云端增强）──
				//   注意：MemorySettingsRow 末尾自带 CostPanel，面板已有独立「统计与消耗」分区 ⇒ 传 __hideCost 避免重复渲染
				Section("基础设置", "整合节奏、监控、云端模型增强配置",
					react.createElement("div", { style: cardBoxStyle },
						react.createElement(MemorySettingsRow, Object.assign({}, props, { __hideHeader: true, __hideCost: true, __cloudDefaultOpen: true }))
					)
				),
				// ── 统计与消耗（只读） ──
				Section("统计与消耗", "检查点写入 / 注入 / 提醒 / 检索 / dream 的 token 与耗时（只读）",
					react.createElement("div", { style: cardBoxStyle },
						react.createElement(CostPanel, null)
					)
				)
			);
		}
		function MemoryPanelIcon(props) {
			const sz = (props && props.size) || 18;
			return react.createElement("svg", {
				width: sz, height: sz, viewBox: "0 0 24 24", fill: "none",
				stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round",
				"aria-hidden": "true"
			},
				react.createElement("ellipse", { cx: "12", cy: "5", rx: "8", ry: "3" }),
				react.createElement("path", { d: "M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" }),
				react.createElement("path", { d: "M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" })
			);
		}

		// [4.5.47] 设置页 → 记忆：只留一个跳转入口，完整配置搬到左侧「记忆」面板（用户在那边看到的是独立工作台）
		//   为什么保留：老用户按老习惯从「设置 → 通用设置」找记忆，不能直接消失。
		function MemorySettingsEntry(props) {
			const { useStore } = props;
			const semanticSearch = useStore((s) => s.semanticSearch) || {};
			const reranker = useStore((s) => s.reranker) || {};
			const queryExpansion = useStore((s) => s.queryExpansion) || {};
			const maintenanceLlm = useStore((s) => s.maintenanceLlm) || {};
			const topicDbOn = useStore((s) => s.memoryTopicDbEnabled);
			const cloudOn = [semanticSearch, reranker, queryExpansion, maintenanceLlm].filter((x) => x && x.enabled).length;
			const rowStyle = { borderBottom: "1px solid var(--dsw-alias-border-l2)", alignItems: "center", gap: "8px", padding: "12px 0", display: "flex", width: "100%" };
			const descStyle = { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", fontWeight: 400, lineHeight: "18px" };
			return react.createElement("div", { style: rowStyle },
				react.createElement("div", { style: { flex: 1, minWidth: 0 } },
					react.createElement("div", { style: { color: "var(--dsw-alias-label-primary)", fontSize: "13px", lineHeight: "20px" } }, "记忆（dsh-memory）"),
					react.createElement("div", { style: descStyle },
						"主题库 " + (topicDbOn ? "已启用" : "未启用") + " · 云端增强 " + cloudOn + "/4 · 完整配置与消耗明细在左侧「记忆」面板")
				),
				react.createElement("button", {
					type: "button",
					style: { height: "28px", padding: "0 12px", borderRadius: "6px", cursor: "pointer",
						border: "1px solid var(--dsw-alias-border-l2)",
						background: "var(--dsw-alias-bg-module-platform)",
						color: "var(--dsw-alias-label-primary)", fontSize: "12px", whiteSpace: "nowrap" },
					onClick: () => {
						try {
							// ctx.layout 不在 client 半区可用，走宿主提供的 panel 导航（DSH 会解析该 id）
							if (typeof window !== "undefined" && window.__dshSelectPanel) { window.__dshSelectPanel(PANEL_ID); return; }
							// 兜底：提示用户手动点左侧
							alert("请点左侧栏的「记忆」图标打开面板");
						} catch (e) { /* 静默 */ }
					}
				}, "打开记忆面板 →")
			);
		}

		// [subagent-model 2026-12-19] 记忆插件子代理模型路由设置（检查点写入 / 合并维护 / 压缩 / dream 自动整合共用）。
		//   真值仍为 /dsh-memory/config（.config.json）；保存走整对象提交，避免半截配置。
		function SubagentModelSection(props) {
			const { useStore, setConfigField } = props;
			const descStyle = props.descStyle || { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", fontWeight: 400, lineHeight: "18px" };
			const saved = useStore((s) => s.subagentModel) || {};
			const savedProvider = typeof saved.provider === "string" ? saved.provider : "";
			const savedModel = typeof saved.model === "string" ? saved.model : "";
			const savedEffort = typeof saved.reasoningEffort === "string" ? saved.reasoningEffort : "";
			const [provider, setProvider] = react.useState(savedProvider);
			const [model, setModel] = react.useState(savedModel);
			const [effort, setEffort] = react.useState(savedEffort);
			// [host-model 2026-12-21] 默认从宿主「已配置模型」里选；未配置或宿主目录不可用时仍可手填 provider/model。
			const [manual, setManual] = react.useState(!(savedProvider && savedModel));
			const [catalog, setCatalog] = react.useState([]);
			const [catalogMsg, setCatalogMsg] = react.useState("正在读取宿主已配置模型…");
			const [loadingCatalog, setLoadingCatalog] = react.useState(false);
			const [busy, setBusy] = react.useState(false);
			const [notice, setNotice] = react.useState("");
			const [error, setError] = react.useState("");
			const modelValueOf = (p, m) => JSON.stringify([String(p || ""), String(m || "")]);
			const loadCatalog = () => {
				setLoadingCatalog(true);
				Promise.resolve(fetch("/dsh-memory/host-models.json", { cache: "no-store" }))
					.then((r) => (r && r.ok ? r.json() : null))
					.then((j) => {
						setLoadingCatalog(false);
						if (!j || j.ok !== true) { setCatalog([]); setCatalogMsg("读取宿主模型失败：" + ((j && (j.error || j.message)) || "宿主未返回模型目录") + "；可点「手动填写」"); return; }
						const list = Array.isArray(j.models) ? j.models.filter((m) => m && m.provider && m.model) : [];
						setCatalog(list);
						setCatalogMsg(list.length ? ("宿主已配置 " + list.length + " 个模型，可直接选择，无需填写 API Key。") : "宿主模型目录为空；可在 DSH 中配置模型提供方，或点「手动填写」。");
					})
					.catch((e) => { setLoadingCatalog(false); setCatalog([]); setCatalogMsg("读取宿主模型失败：" + ((e && e.message) || String(e)) + "；可点「手动填写」"); });
			};
			react.useEffect(() => { loadCatalog(); }, []);
			// 真值变化（保存成功/外部刷新）后同步草稿；输入期间 saved 不变，不会打断输入。
			react.useEffect(() => {
				setProvider(savedProvider);
				setModel(savedModel);
				setEffort(savedEffort);
				if (savedProvider && savedModel) setManual(false);
			}, [savedProvider, savedModel, savedEffort]);
			const inputStyle = {
				height: "32px", minWidth: "120px", flex: "1 1 140px", boxSizing: "border-box",
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "8px",
				background: "var(--dsw-alias-bg-module-platform)", color: "var(--dsw-alias-label-primary)",
				padding: "0 10px", font: "inherit", fontSize: "12px"
			};
			const btnStyle = (primary) => ({
				height: "30px", padding: "0 12px", borderRadius: "8px", cursor: busy ? "default" : "pointer",
				fontSize: "12px", whiteSpace: "nowrap", opacity: busy ? 0.6 : 1,
				border: "1px solid var(--dsw-alias-border-l2)",
				background: primary ? "var(--dsw-alias-bg-module-platform)" : "transparent",
				color: "var(--dsw-alias-label-primary)"
			});
			const saveRoute = (next) => {
				if (busy) return;
				setBusy(true); setNotice(""); setError("");
				Promise.resolve(setConfigField("subagentModel", next)).then((r) => {
					setBusy(false);
					if (r && r.ok === true) setNotice("已保存，下一次记忆子代理启动起生效");
					else setError("保存失败：" + ((r && r.error) || "未知错误"));
				}).catch((e) => {
					setBusy(false);
					setError("保存失败：" + ((e && e.message) || String(e)));
				});
			};
			const onSave = () => {
				const p = String(provider || "").trim(), m = String(model || "").trim(), e = String(effort || "").trim();
				if (!p && !m && !e) { saveRoute({ provider: "", model: "", reasoningEffort: "" }); return; }
				if (!p || !m) { setNotice(""); setError("Provider 与 Model 必须成对填写；都留空 = 跟随当前对话默认"); return; }
				saveRoute({ provider: p, model: m, reasoningEffort: e });
			};
			const onClear = () => { if (!busy) saveRoute({ provider: "", model: "", reasoningEffort: "" }); };
			const active = !!(savedProvider && savedModel);
			const draftValue = manual ? "__manual__" : (provider && model ? modelValueOf(provider, model) : "");
			const renderOptions = () => {
				const opts = [react.createElement("option", { key: "default", value: "" }, "跟随当前对话默认（不单独指定路由）")];
				const seen = new Set();
				for (const m of catalog) {
					const value = modelValueOf(m.provider, m.model);
					if (seen.has(value)) continue;
					seen.add(value);
					opts.push(react.createElement("option", { key: value, value: value }, String(m.providerName || m.provider) + " / " + String(m.name || m.model) + (String(m.name || m.model) !== String(m.model) ? "（" + m.model + "）" : "")));
				}
				if (provider && model && !seen.has(modelValueOf(provider, model))) {
					opts.push(react.createElement("option", { key: "current-not-listed", value: modelValueOf(provider, model) }, "当前配置：" + provider + " / " + model + "（宿主模型目录未列出）"));
				}
				opts.push(react.createElement("option", { key: "manual", value: "__manual__" }, "手动填写 Provider / Model…"));
				return opts;
			};
			const onPick = (value) => {
				setError(""); setNotice("");
				if (value === "__manual__") { setManual(true); return; }
				setManual(false);
				if (!value) { setProvider(""); setModel(""); setEffort(""); return; }
				try {
					const arr = JSON.parse(value);
					const p = String(arr && arr[0] || ""), m = String(arr && arr[1] || "");
					if (p !== provider || m !== model) setEffort("");
					setProvider(p); setModel(m);
				} catch (e) { setManual(true); }
			};
			return react.createElement("div", { style: { borderTop: "1px solid var(--dsw-alias-border-l2)", padding: "12px 0", display: "flex", flexDirection: "column", gap: "8px", width: "100%" } },
				react.createElement("div", { style: { color: "var(--dsw-alias-label-primary)", fontSize: "13px", lineHeight: "20px", fontWeight: 500 } }, "记忆子代理模型（可选宿主已配置模型）"),
				react.createElement("div", { style: descStyle }, "检查点写入、合并维护、压缩、自动整合（dream）等记忆插件子代理使用的模型；只影响这些子代理，不改主对话或其他子代理。留空 = 跟随当前对话默认；也可直接选择宿主已配置的模型（复用宿主凭据，无需再填 API Key）；保存后下一次子代理启动生效。"),
				react.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" } },
					react.createElement("select", {
						"aria-label": "选择宿主已配置模型", style: Object.assign({}, inputStyle, { flex: "2 1 300px" }), value: draftValue, disabled: busy,
						onChange: (e) => onPick(e.target.value)
					}, renderOptions()),
					react.createElement("button", { type: "button", disabled: busy || loadingCatalog, style: btnStyle(false), onClick: loadCatalog }, loadingCatalog ? "刷新中…" : "刷新模型列表")
				),
				react.createElement("div", { style: descStyle }, catalogMsg),
				manual ? react.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" } },
					react.createElement("input", {
						"aria-label": "子代理 Provider", placeholder: "Provider，如 deepseek / commandcode", style: inputStyle,
						value: provider, disabled: busy,
						onChange: (e) => { setProvider(e.target.value); setError(""); setNotice(""); }
					}),
					react.createElement("input", {
						"aria-label": "子代理 Model", placeholder: "Model，如 deepseek-chat / deepseek/DeepSeek-V4.1-Flash", style: inputStyle,
						value: model, disabled: busy,
						onChange: (e) => { setModel(e.target.value); setError(""); setNotice(""); }
					})
				) : null,
				react.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" } },
					react.createElement("input", {
						"aria-label": "推理强度（可空）", placeholder: "推理强度（可空，留空用模型默认，如 low / high / max）", style: inputStyle,
						value: effort, disabled: busy,
						onChange: (e) => { setEffort(e.target.value); setError(""); setNotice(""); }
					})
				),
				react.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" } },
					react.createElement("button", { type: "button", disabled: busy, style: btnStyle(true), onClick: onSave }, busy ? "保存中…" : "保存模型路由"),
					react.createElement("button", { type: "button", disabled: busy || !active, style: btnStyle(false), onClick: onClear }, "清空（跟随当前对话默认）"),
					react.createElement("span", { style: Object.assign({}, descStyle, { marginLeft: "4px" }) }, "当前生效：" + (active ? (savedProvider + " / " + savedModel + (savedEffort ? " · 推理强度 " + savedEffort : "")) : "跟随当前对话默认"))
				),
				error ? react.createElement("div", { role: "alert", style: Object.assign({}, descStyle, { color: "var(--dsw-alias-state-error-primary, #d32f2f)" }) }, "⚠️ " + error) : null,
				notice ? react.createElement("div", { style: Object.assign({}, descStyle, { color: "var(--dsw-alias-state-success-primary, #16a34a)" }) }, notice) : null
			);
		}

		// 通用设置 → 记忆（一行一项：每个配置项独立一行，左标签右控件 + 分割线）
		function MemorySettingsRow(props) {
			const { useStore, setConfigField } = props;
			// [2026-09-23 真机实测修复] 槽框架**不把 store 的 actions 注入 props**（只给 useStore/store + injected() 的返回值），
			//   原写法 setDaysDraft/clearDaysDraft/setSaveState 实为 undefined ⇒ onChange/onBlur 抛
			//   "TypeError: setDaysDraft is not a function"（浏览器现场捕获）⇒ 输入框永远弹回，一个字都敲不进去。
			//   改为组件内 useState 草稿态，不再依赖框架注入约定。
			const [saving, setSaving] = react.useState(false);
			const [errMsg, setErrMsg] = react.useState("");
			const setSaveState = (s, e) => { setSaving(!!s); setErrMsg(e || ""); };
			// [CRA M1 修复 2026-11-05] 子代理摘要回溯天数：本地草稿 + 失焦提交（沿用原漏网天数的交互口径，范围 1~90）。
			//   为什么保留：审计证明 `staleSessionDays` 仍被子代理摘要通道真实读取（index.js#5969/#6025/#20219）。
			const [daysDraft, setDaysDraft] = react.useState(null);
			const commitDays = (text) => {
				const raw = String(text == null ? "" : text).trim();
				const v = parseInt(raw, 10);
				if (!(Number.isFinite(v) && v >= 1 && v <= 90)) { setDaysDraft(null); return; }
				if (v === staleSessionDays) { setDaysDraft(null); return; }
				setSaveState(true, "");
				Promise.resolve(setConfigField("staleSessionDays", v)).then((r) => {
					if (r && r.ok === true) { setDaysDraft(null); setSaveState(false, ""); }
					else setSaveState(false, "保存失败：" + ((r && r.error) || ""));
				}).catch(() => { setSaveState(false, "保存失败"); });
			};
			const integrateEnabled = useStore((s) => s.integrateEnabled);
			const integrateDays = useStore((s) => s.integrateDays);
			const staleSessionDays = useStore((s) => s.staleSessionDays);   // [CRA M1]
			const monitorEnabled = useStore((s) => s.monitorEnabled);
			const status = useStore((s) => s.status);
			// [2026-09-23] 草稿/保存中/错误一律取组件本地态（原先读 store actions，实测未注入，全部 undefined）
			const configError = errMsg;

			// 每行：水平 flex + 下方分割线（对齐 DSH 原生行）
			const rowStyle = { borderBottom: "1px solid var(--dsw-alias-border-l2)", alignItems: "center", gap: "8px", padding: "12px 0", display: "flex", width: "100%" };
			const labelStyle = { flex: 1, minWidth: 0, color: "var(--dsw-alias-label-primary)", fontSize: "13px", lineHeight: "20px" };
			const titleStyle = { color: "var(--dsw-alias-label-primary)", fontSize: "14px", fontWeight: 500, lineHeight: "22px" };
			const descStyle = { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", fontWeight: 400, lineHeight: "18px" };
			const inputStyle = { width: "56px", height: "36px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "18px", background: "var(--dsw-alias-bg-module-platform)", color: "var(--dsw-alias-label-primary)", padding: "0 12px", font: "inherit", textAlign: "center" };

			// 一行：标签（左）+ 控件（右）
			const itemRow = (label, controls) =>
				react.createElement("div", { style: rowStyle },
					react.createElement("div", { style: labelStyle }, label),
					controls
				);

			// [4.5.47] 面板内嵌时：隐藏自带标题行（面板已有页头）+ 去掉最外层分割线（卡片自带边框）
			const inPanel = props && props.__hideHeader === true;
			return react.createElement("div", { style: { display: "flex", flexDirection: "column", width: "100%" } },
				// 标题行
				inPanel ? null : react.createElement("div", { style: rowStyle },
					react.createElement("div", { style: { flex: 1, minWidth: 0 } },
						react.createElement("div", { style: titleStyle },
							"记忆（dsh-memory）",
							status === "unavailable" ? "（设置不可用）" : ""
						)
					)
				),
				// [2026-09-23] 配置保存反馈（失败时显示；成功/未编辑时不占位）
				configError
					? react.createElement("div", { style: Object.assign({}, descStyle, { padding: "0 0 10px", color: "var(--dsw-alias-state-error-primary, #d32f2f)" }) }, "⚠️ " + configError)
					: null,
				// 行：子代理摘要回溯天数（[CRA M1] 该参数仍生效——被子代理摘要通道读取，不能删 UI）
				itemRow("子代理摘要回溯天数",
					react.createElement("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
						react.createElement("input", {
							type: "number", min: 1, max: 90, style: inputStyle,
							value: daysDraft === null ? String(staleSessionDays == null ? 5 : staleSessionDays) : daysDraft,
							title: "子代理会话摘要的回溯天数（天，1~90）",
							onChange: (e) => { setDaysDraft(e.target.value); setSaveState(false, ""); },
							onBlur: () => commitDays(daysDraft)
						}),
						react.createElement("span", { style: descStyle }, "天")
					)
				),
				// 行：自动整合（开关 + 间隔）
				itemRow("自动整合记忆",
					react.createElement("div", { style: { display: "flex", alignItems: "center", gap: "10px" } },
						react.createElement("input", {
							type: "checkbox", checked: !!integrateEnabled,
							title: "每 N 天自动整合记忆（提升/精简/去重，子代理执行）",
							style: { width: "16px", height: "16px", cursor: "pointer" },
							onChange: (e) => { Promise.resolve(setConfigField("integrateEnabled", e.target.checked)).then((r) => { if (!(r && r.ok === true)) setSaveState(false, "保存失败：" + ((r && r.error) || "")); else setSaveState(false, ""); }); }
						}),
						react.createElement("input", {
							type: "number", min: 1, max: 90, value: integrateDays, style: inputStyle,
							title: "自动整合间隔（天）", disabled: !integrateEnabled,
							onChange: (e) => { const v = parseInt(e.target.value, 10); if (!Number.isNaN(v) && v >= 1 && v <= 90) { Promise.resolve(setConfigField("integrateDays", v)).then((r) => { if (!(r && r.ok === true)) setSaveState(false, "保存失败：" + ((r && r.error) || "")); else setSaveState(false, ""); }); } }
						}),
						react.createElement("span", { style: { fontSize: "13px", color: "var(--dsw-alias-label-tertiary)" } }, "天/次")
					)
				),
				// 行：使用监控开关
				itemRow("使用监控",
					react.createElement("input", {
						type: "checkbox", checked: !!monitorEnabled,
						title: "记录提醒/查询/错误事件到 .monitor.json，供统计面板实时展示；用于使用一段时间后优化",
						style: { width: "16px", height: "16px", cursor: "pointer" },
						onChange: (e) => { Promise.resolve(setConfigField("monitorEnabled", e.target.checked)).then((r) => { if (!(r && r.ok === true)) setSaveState(false, "保存失败：" + ((r && r.error) || "")); else setSaveState(false, ""); }); }
					})
				),
				// [subagent-model 2026-12-19] 记忆插件子代理的独立模型路由（用户自配；默认跟随当前对话）
				react.createElement(SubagentModelSection, { useStore: useStore, setConfigField: setConfigField, descStyle: descStyle }),
				// 行：统计面板入口（v2.4.3 起设置页不再内嵌汇总文本，详情由面板实时展示）
				react.createElement("div", { style: rowStyle },
					react.createElement("div", { style: labelStyle }, "记忆使用统计"),
					// [settings-note-stat 2026-11-07] 桌面端（dsh-app://app）的 fetch 经 Electron 协议处理器**转发给已认证 Host**
					//   （asar lib/main.js#20617-20626 / forwardWebRequest#15877-15907）⇒ /dsh-memory/* 可达；
					//   旧注释「桌面端 fetch 实测 400」是过期结论，已失效。
					//   仍保留：`<a target="_blank">` 被 setWindowOpenHandler 拦 ⇒ 桌面端点击给 /memory-panel 指引（链接只服务 web 端）。
					react.createElement("a", {
						href: "/dsh-memory/stats",
						target: "_blank",
						rel: "noopener noreferrer",
						onClick: (e) => {
							try {
								if (typeof location === "undefined" || location.protocol !== "dsh-app:") return;   // web 端走原生新标签页
								e.preventDefault();
								setSaveState(false, "桌面端请发 /memory-panel 打开（宿主调用系统浏览器；dsh-app 里 target=_blank 会被拦）");
							} catch (err) { /* 非浏览器环境忽略 */ }
						},
						style: { fontSize: "13px", color: "var(--dsw-alias-link, #3b82f6)", textDecoration: "underline", cursor: "pointer", whiteSpace: "nowrap" }
					}, "📊 打开详细统计面板")
				),
				// [4.5.46] 可选云端模型增强配置（Embedding / Reranker / 零命中改写 / 独立维护模型）
				react.createElement(CloudAiSettingsSection, { useStore: useStore, setConfigField: setConfigField, rowStyle: rowStyle, labelStyle: labelStyle, descStyle: descStyle, defaultOpen: !!(props && props.__cloudDefaultOpen) }),
				// [settings-note-stat 2026-11-07] 会话笔记未提炼（只读一行；失败/未就绪/flag 关/零值 ⇒ 静默隐藏）
				react.createElement(NoteStatRow, { rowStyle: rowStyle, labelStyle: labelStyle, descStyle: descStyle }),
				// [P3-3 消耗记账] 「消耗」页签（追加段；只读，上方既有行与逻辑零改动）
				//   [4.5.47] 面板内嵌时传 __hideCost（面板有独立「统计与消耗」分区，否则同一区块渲染两次）
				(props && props.__hideCost === true) ? null : react.createElement(CostPanel, null)
			);
		}
		// ═══════════════════════ [P3-3 消耗记账]「消耗」页签（追加段） ═══════════════════════
		// 只读展示：GET /dsh-memory/stats.json 的 cost 段（结构见 13-p3-design.md §5.2）；
		// 不提供清空/改阈值按钮（阈值仍由 /dream 自校准）；只用 react.useState，展开/刷新时才 fetch。
		const COST_KINDS = [
			["checkpointWrite", "检查点写入"], ["rebuildInject", "压缩后重灌"], ["startupInject", "启动注入"], ["recallReminder", "记忆提醒（R3/RT 合计）"],
			["hintA", "提醒 A"], ["hintB", "提醒 B"], ["hintC", "提醒 C"], ["memorySearch", "记忆检索"], ["dream", "dream 整合"],
			["maint", "合并维护"], ["export", "导出"]
		];
		// [G6][2026-11-05] kind → 中文名映射；**未知 kind 回落原字符串**（历史账本里可能还有已下线的 archive 等），
		//   绝不把 label 渲染成 undefined/空（旧写法靠 COST_KINDS 一一对应，删一项 ⇒ 该环节静默消失）。
		const COST_KIND_LABEL = (() => { const m = {}; for (const x of COST_KINDS) m[x[0]] = x[1]; return m; })();
		// 宿主 usage 三桶不属于插件自身开销（2026-11-03 用户口径），面板恒不展示；未知 kind 追加行时也要排除
		const COST_HIDDEN_KINDS = { hostUsage: 1, hostMain: 1, hostSub: 1 };
		function costKindLabel(k) { return COST_KIND_LABEL[k] || String(k); }
		const COST_TRIGGERS = [["T1", "阈值50%"], ["T2", "阈值75%"], ["T3", "阈值90%"], ["T4", "压缩"], ["T5", "收尾"]];
		function costNum(v) { return typeof v === "number" && isFinite(v) ? v : 0; }
		function costPad(n) { return (n < 10 ? "0" : "") + n; }
		function costFmt(n) {
			n = costNum(n);
			const a = Math.abs(n), f = (v, u) => String(Math.round(v * 100) / 100) + u;
			return a >= 1e9 ? f(n / 1e9, "B") : a >= 1e6 ? f(n / 1e6, "M") : a >= 1e3 ? f(n / 1e3, "K") : String(Math.round(n));
		}
		function costDur(ms) {
			ms = costNum(ms);
			return ms <= 0 ? "-" : ms < 1000 ? Math.round(ms) + "ms" : ms < 60000 ? (ms / 1000).toFixed(1) + "s" : (ms / 60000).toFixed(1) + "min";
		}
		function costDayKey() { const d = new Date(); return d.getFullYear() + "-" + costPad(d.getMonth() + 1) + "-" + costPad(d.getDate()); }
		function costRec(map, kind) { return map && typeof map === "object" && map[kind] && typeof map[kind] === "object" ? map[kind] : {}; }
		// 宿主 stats.json 现行口径 = p3-cost.js 的 summarize() 输出（today/byKind/trend7d/topSessions）；
		// 同时兼容直接下发 §5.2 原始账本（daily/totals/events）的情况。
		function costDayMapOf(cost, key) {
			if (!cost || typeof cost !== "object") return null;
			if (cost.byKind && cost.today) {
				const map = {}, real = cost.today.real || {};
				for (const x of COST_KINDS) { const r = cost.byKind[x[0]]; if (r) map[x[0]] = r; }
				// [G6] 已知列表之外的历史 kind（如已下线的 archive）照原样带进 map，渲染层用原字符串兜底，不静默吞掉
				for (const k in cost.byKind) {
					if (!Object.prototype.hasOwnProperty.call(cost.byKind, k)) continue;
					if (map[k] || COST_KIND_LABEL[k] || COST_HIDDEN_KINDS[k]) continue;
					const r = cost.byKind[k];
					if (r && typeof r === "object") map[k] = r;
				}
				map.hostUsage = { inTokens: real.inTokens, outTokens: real.outTokens, cacheRead: real.cacheRead, totalTokens: real.totalTokens, turns: real.turns };
				return map;
			}
			return cost.daily && typeof cost.daily === "object" ? (cost.daily[key] || null) : null;
		}
		// 单日合计：真实 tokens 只来自 hostUsage；估算 tokens 累加各环节 estTokens
		function costSum(dayMap) {
			const out = { n: 0, est: 0, inChars: 0, outChars: 0, fail: 0, retry: 0, inTokens: 0, outTokens: 0, cacheRead: 0, totalTokens: 0, turns: 0 };
			for (const x of COST_KINDS) {
				const k = x[0], r = costRec(dayMap, k);
				out.est += costNum(r.estTokens);
				if (k !== "hostUsage") { out.n += costNum(r.n); out.inChars += costNum(r.inChars); out.outChars += costNum(r.outChars); out.fail += costNum(r.fail); out.retry += costNum(r.retry); continue; }
				out.inTokens += costNum(r.inTokens); out.outTokens += costNum(r.outTokens); out.cacheRead += costNum(r.cacheRead);
				out.totalTokens += costNum(r.totalTokens); out.turns += costNum(r.turns);
			}
			if (!out.totalTokens) out.totalTokens = out.inTokens + out.outTokens + out.cacheRead;
			return out;
		}
		// 最近 days 天趋势（升序；缺日补零）
		function costTrend(cost, days) {
			if (cost && Array.isArray(cost.trend7d) && cost.trend7d.length) return cost.trend7d.slice(-days).map((x) => ({ date: x.date, est: costNum(x.estTokens), n: costNum(x.n), real: costNum(x.real) }));
			const out = [], now = new Date();
			for (let i = days - 1; i >= 0; i--) {
				const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
				const key = d.getFullYear() + "-" + costPad(d.getMonth() + 1) + "-" + costPad(d.getDate());
				const s = costSum(costDayMapOf(cost, key));
				out.push({ date: key, est: s.est, n: s.n, real: s.totalTokens });
			}
			return out;
		}
		// 今日触发档位（summarize 已算好直接取；原始账本按事件 d 归集，全都不带 d 时退化为最近窗口）
		function costTriggers(cost) {
			if (cost && cost.today && cost.today.triggers) return cost.today.triggers;
			const evs = cost && Array.isArray(cost.events) ? cost.events : [], today = costDayKey(), hasD = evs.some((e) => e && typeof e.d === "string");
			const out = { total: 0 };
			for (let t = 0; t < COST_TRIGGERS.length; t++) out[COST_TRIGGERS[t][0]] = 0;
			for (let i = 0; i < evs.length; i++) {
				const ev = evs[i];
				if (!ev || ev.kind !== "checkpointWrite") continue;
				if (hasD && ev.d !== today) continue;
				let lv = typeof ev.trigger === "string" && /^T[1-6]$/.test(ev.trigger) ? ev.trigger : null;
				if (!lv && typeof ev.note === "string") { const m = /^(T[1-6])\b/.exec(ev.note.trim()); if (m) lv = m[1]; }
				if (lv) { out[lv] += 1; out.total += 1; }
			}
			return out;
		}
		// 今日检查点写入 Top 会话（summarize 已算好直接取；否则按事件聚合、估算 tokens 降序）
		function costTopSessions(cost, limit) {
			if (cost && Array.isArray(cost.topSessions)) return cost.topSessions.slice(0, limit).map((x) => ({ sid: x.sid, n: costNum(x.n), est: costNum(x.estTokens) }));
			const evs = cost && Array.isArray(cost.events) ? cost.events : [], today = costDayKey(), hasD = evs.some((e) => e && typeof e.d === "string");
			const bySid = {}, list = [];
			for (let i = 0; i < evs.length; i++) {
				const ev = evs[i];
				if (!ev || ev.kind !== "checkpointWrite") continue;
				if (hasD && ev.d !== today) continue;
				const sid = typeof ev.sid === "string" && ev.sid ? ev.sid : "（未知会话）";
				const a = bySid[sid] || (bySid[sid] = { sid: sid, n: 0, est: 0 });
				a.n += 1; a.est += costNum(ev.estTokens);
			}
			for (const k in bySid) if (Object.prototype.hasOwnProperty.call(bySid, k)) list.push(bySid[k]);
			list.sort((a, b) => (b.est - a.est) || (b.n - a.n));
			return list.slice(0, limit);
		}

		// 「消耗」页签本体：折叠行 + 展开的只读明细（今日 / 分环节 / 7 天趋势 / Top 会话）
		function CostPanel() {
			const [open, setOpen] = react.useState(false);
			const [cost, setCost] = react.useState(null);
			const [msg, setMsg] = react.useState("");
			const [at, setAt] = react.useState("");
			const load = () => {
				setMsg("读取中…");
				fetch("/dsh-memory/stats.json", { cache: "no-store" })
					.then((r) => (r.ok ? r.json() : Promise.reject(new Error("http " + r.status))))
					.then((j) => {
						const c = j && j.cost && typeof j.cost === "object" ? j.cost : null;
						setCost(c);
						setMsg(c ? "" : "宿主未下发 cost 段（尚未接线或尚无记账）");
						setAt(new Date().toLocaleTimeString());
					})
					.catch((e) => { setCost(null); setMsg("读取失败：" + ((e && e.message) || String(e))); setAt(new Date().toLocaleTimeString()); });
			};
			const toggle = () => { const next = !open; setOpen(next); if (next) load(); };
			const rowStyle = { borderBottom: "1px solid var(--dsw-alias-border-l2)", display: "flex", alignItems: "center", gap: "8px", padding: "12px 0", width: "100%" };
			const labelStyle = { flex: 1, minWidth: 0, color: "var(--dsw-alias-label-primary)", fontSize: "13px", lineHeight: "20px" };
			const descStyle = { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", fontWeight: 400, lineHeight: "18px" };
			const tabStyle = { height: "30px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "15px", background: "0 0", color: "var(--dsw-alias-label-primary)", cursor: "pointer", display: "inline-flex", alignItems: "center", font: "inherit", fontSize: "12px", padding: "0 12px", whiteSpace: "nowrap" };
			const tabOn = { background: "var(--dsw-alias-state-business-tertiary)", borderColor: "transparent", color: "var(--dsw-alias-state-business-primary)" };
			const boxStyle = { border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "12px", background: "var(--dsw-alias-bg-module-platform)", marginTop: "8px", padding: "10px 12px" };
			const thStyle = { color: "var(--dsw-alias-label-tertiary)", fontSize: "11.5px", fontWeight: 500, padding: "4px 8px 4px 0", textAlign: "right", whiteSpace: "nowrap" };
			const tdStyle = { color: "var(--dsw-alias-label-primary)", fontVariantNumeric: "tabular-nums", fontSize: "12px", padding: "4px 8px 4px 0", textAlign: "right", whiteSpace: "nowrap" };
			const h4Style = { color: "var(--dsw-alias-label-primary)", fontSize: "12.5px", fontWeight: 600, margin: "0 0 6px" };
			const cell = (v, first) => react.createElement("td", { style: first ? Object.assign({}, tdStyle, { textAlign: "left" }) : tdStyle }, v);

			const children = [react.createElement("div", { key: "head", style: rowStyle },
				react.createElement("div", { style: labelStyle },
					react.createElement("div", null, "消耗记账（只读）"),
					react.createElement("div", { style: descStyle }, "检查点写入 / 注入 / 提醒 / 检索 / dream 的 token 与耗时；真实 usage 来自宿主，注入面为字符数估算（≈4 字符/token）")
				),
				react.createElement("button", { type: "button", style: Object.assign({}, tabStyle, open ? tabOn : {}), "aria-pressed": open, onClick: toggle }, open ? "消耗 ▾" : "消耗 ▸")
			)];

			if (open) {
				const body = [react.createElement("div", { key: "meta", style: Object.assign({}, descStyle, { display: "flex", alignItems: "center", gap: "8px" }) },
					react.createElement("span", { style: { flex: 1, minWidth: 0 } }, msg || ("更新于 " + (at || "-") + " · 面板只读，阈值由 /dream 自校准")),
					react.createElement("button", { type: "button", style: Object.assign({}, tabStyle, { height: "24px", borderRadius: "12px", padding: "0 10px" }), onClick: load }, "刷新")
				)];
				if (cost) {
					const todayKey = (cost.today && cost.today.dateKey) || costDayKey();
					const dayMap = costDayMapOf(cost, todayKey), day = costSum(dayMap);
					const trig = costTriggers(cost), trend = costTrend(cost, 7), tops = costTopSessions(cost, 5);
					const trigText = COST_TRIGGERS.filter((x) => trig[x[0]] > 0).map((x) => x[1] + " " + trig[x[0]] + " 次").join(" · ") || "0 次";
					body.push(react.createElement("div", { key: "today", style: boxStyle },
						react.createElement("div", { style: h4Style }, "今日（" + todayKey + "）"),
						// [口径][2026-11-03 用户] 只展示**记忆代理自身**的消耗：
						//   宿主 usage（主会话对话 + 子代理混桶）不是插件开销，面板不再展示（原「真实 tokens」行已删）。
						react.createElement("div", { style: descStyle }, "插件自身估算 tokens：" + costFmt(day.est) + "（分环节见下表；只含检查点/注入/提醒/检索/dream/归档等插件行为）"),
						react.createElement("div", { style: descStyle }, "触发：" + trigText),
						react.createElement("div", { style: descStyle }, "失败：" + day.fail + " 次" + (day.retry > 0 ? "（已重试 " + day.retry + " 次）" : ""))
					));
					// [G6] 已知环节按固定顺序在前，历史未知 kind（如已下线的 archive）追加在后；label 回落原字符串，不崩不吞
					const extraKinds = dayMap ? Object.keys(dayMap).filter((k) => !COST_KIND_LABEL[k] && !COST_HIDDEN_KINDS[k]) : [];
					const rows = COST_KINDS.map((x) => x[0]).concat(extraKinds).map((k) => {
						const r = costRec(dayMap, k), n = costNum(r.n);
						return { kind: k, label: costKindLabel(k), n: n, inChars: costNum(r.inChars), outChars: costNum(r.outChars), est: costNum(r.estTokens), avg: n > 0 ? costNum(r.durMs) / n : 0, fail: costNum(r.fail) };
					}).filter((r) => r.n > 0 || r.est > 0 || r.inChars > 0 || r.fail > 0);
					body.push(react.createElement("div", { key: "kinds", style: boxStyle },
						react.createElement("div", { style: h4Style }, "分环节（今日）"),
						rows.length === 0
							? react.createElement("div", { style: descStyle }, "今日暂无记账")
							: react.createElement("table", { style: { borderCollapse: "collapse", width: "100%" } },
								react.createElement("thead", null, react.createElement("tr", null,
									react.createElement("th", { style: Object.assign({}, thStyle, { textAlign: "left" }) }, "环节"),
									react.createElement("th", { style: thStyle }, "次数"),
									react.createElement("th", { style: thStyle }, "输入字符"),
									react.createElement("th", { style: thStyle }, "输出字符"),
									react.createElement("th", { style: thStyle }, "估算tokens"),
									react.createElement("th", { style: thStyle }, "均时长"),
									react.createElement("th", { style: thStyle }, "失败")
								)),
								react.createElement("tbody", null, rows.map((r) => react.createElement("tr", { key: r.kind },
									cell(r.label, true), cell(r.n), cell(costFmt(r.inChars)), cell(costFmt(r.outChars)), cell(costFmt(r.est)), cell(costDur(r.avg)), cell(r.fail)
								)))
							)
					));
					const maxEst = Math.max.apply(null, trend.map((x) => x.est).concat([1]));
					body.push(react.createElement("div", { key: "trend", style: boxStyle },
						react.createElement("div", { style: h4Style }, "7 天趋势（估算 tokens / 次数）"),
						trend.map((x) => react.createElement("div", { key: x.date, style: { display: "flex", alignItems: "center", gap: "6px", marginTop: "3px" } },
							react.createElement("span", { style: { width: "42px", color: "var(--dsw-alias-label-tertiary)", fontSize: "11px" } }, x.date.slice(5)),
							react.createElement("div", { style: { flex: 1, height: "8px", borderRadius: "4px", background: "var(--dsw-alias-border-l2)", overflow: "hidden" } },
								react.createElement("div", { style: { width: Math.round((x.est / maxEst) * 100) + "%", height: "100%", background: "var(--dsw-alias-state-business-primary)" } })),
							react.createElement("span", { style: { width: "86px", color: "var(--dsw-alias-label-tertiary)", fontSize: "11px", textAlign: "right", fontVariantNumeric: "tabular-nums" } }, costFmt(x.est) + " / " + x.n + "次")
						))
					));
					body.push(react.createElement("div", { key: "tops", style: boxStyle },
						react.createElement("div", { style: h4Style }, "Top 会话（今日检查点写入估算 tokens）"),
						tops.length === 0
							? react.createElement("div", { style: descStyle }, "今日暂无检查点写入事件")
							: tops.map((x) => react.createElement("div", { key: x.sid, style: Object.assign({}, descStyle, { display: "flex", gap: "8px" }) },
								react.createElement("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, x.sid),
								react.createElement("span", { style: { fontVariantNumeric: "tabular-nums" } }, x.n + " 次 · " + costFmt(x.est) + " tok")
							))
					));
				}
				children.push(react.createElement("div", { key: "body", style: { width: "100%" } }, body));
			}
			return react.createElement("div", { style: { display: "flex", flexDirection: "column", width: "100%" } }, children);
		}

		// ═══ [header-memory-indicator 2026-11-07] 会话标题栏「本会话记忆状态」单枚胶囊 ═══
		//   形态（CRA 定稿 docs/audit/header-memory-indicator_CRA_2026-11-07.md）：正常态**整枚隐藏**；
		//   压缩等待 `⏳ 整理中 12s`（蓝，秒数递增 + 呼吸动画）；待整理积压 `30 句待整理`（黄）；优先级 等待 > 积压 > 隐藏。
		//   tooltip 用原生 title；点击 web 端新标签开 /dsh-memory/stats，桌面端（dsh-app:）给 /memory-panel 指引。
		//   数据源：GET /dsh-memory/wait.json（2s；仅 active 且 sid8 匹配当前会话才显示，别的会话压缩不串）/
		//           GET /dsh-memory/note-stat.json?sid=<sessionId>（15s；per-session 未提炼句数 ≥ 阈值才显示）。
		//   纪律：失败静默隐藏；sessionId 变化 ⇒ abort 旧请求 + 清旧值 + 立即重取；卸载必清 timer；页面隐藏暂停轮询。
		const HEADER_NOTE_MIN = 10;     // 积压阈值：<10 句不焦虑，避免标题栏常驻（CRA §6.4）
		const HEADER_WAIT_MS = 2000;
		const HEADER_NOTE_MS = 15000;
		function headerSid8(sessionId) {
			const s = String(sessionId || "").replace(/^session-/, "");
			const m = /^([0-9a-f]{8})/.exec(s);
			return m ? m[1] : "";
		}
		let headerStyleInjected = false;
		function ensureHeaderStyle() {
			try {
				if (headerStyleInjected || typeof document === "undefined" || !document.head) return;
				if (document.getElementById("dsh-memory-header-style")) { headerStyleInjected = true; return; }
				const st = document.createElement("style");
				st.id = "dsh-memory-header-style";
				st.textContent = "@keyframes dsh-memory-wait-breathe{0%,100%{opacity:.65}50%{opacity:1}}";
				document.head.appendChild(st);
				headerStyleInjected = true;
			} catch (e) { /* 忽略 */ }
		}
		function HeaderMemoryIndicator(props) {
			const sessionId = props && props.sessionId;
			const sid8 = headerSid8(sessionId);
			const [waitMs, setWaitMs] = react.useState(0);   // >0 = 正在等检查点（已等 ms）
			const [noteN, setNoteN] = react.useState(0);     // >0 = 本会话待提炼句数
			const [hint, setHint] = react.useState(false);   // 桌面端点击后的 /memory-panel 指引
			const [hovered, setHovered] = react.useState(false);   // hover 高亮（内联样式无 :hover）
			const genRef = react.useRef(0);
			const hintTimerRef = react.useRef(null);   // 桌面端指引自动消失（跨 effect 生命周期）
			react.useEffect(() => {
				ensureHeaderStyle();
				if (!sessionId) { setWaitMs(0); setNoteN(0); return undefined; }
				const gen = genRef.current + 1;
				genRef.current = gen;
				setWaitMs(0); setNoteN(0);   // 切会话：立即清旧值，不许显示上个会话残留
				let waitTimer = null, noteTimer = null, waitCtrl = null, noteCtrl = null;
				const alive = () => genRef.current === gen;
				const abortAll = () => {
					try { waitCtrl && waitCtrl.abort(); } catch (e) { /* 忽略 */ }
					try { noteCtrl && noteCtrl.abort(); } catch (e) { /* 忽略 */ }
				};
				const hidden = () => (typeof document !== "undefined" && document.visibilityState === "hidden");
				const tickWait = () => {
					if (hidden()) return;
					try {
						waitCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
						const ctrl = waitCtrl;
						fetch("/dsh-memory/wait.json", { cache: "no-store", signal: ctrl ? ctrl.signal : undefined })
							.then((r) => (r && r.ok ? r.json() : null))
							.then((j) => {
								if (!alive() || !j || j.ok !== true) return;
								const s8 = String(j.sid8 || "");
								if (j.active === true && s8 && s8 === sid8) setWaitMs(Math.max(0, Number(j.elapsedMs) || 0));
								else setWaitMs(0);
							})
							.catch(() => { if (alive()) setWaitMs(0); });
					} catch (e) { /* 静默 */ }
				};
				const tickNote = () => {
					if (hidden()) return;
					try {
						noteCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
						const ctrl = noteCtrl;
						fetch("/dsh-memory/note-stat.json?sid=" + encodeURIComponent(String(sessionId)), { cache: "no-store", signal: ctrl ? ctrl.signal : undefined })
							.then((r) => (r && r.ok ? r.json() : null))
							.then((j) => {
								if (!alive() || !j || j.ok !== true || j.disabled === true || j.ready === false) return;
								const n = Number(j.sentences);
								setNoteN(Number.isFinite(n) && n >= HEADER_NOTE_MIN ? n : 0);
							})
							.catch(() => { if (alive()) setNoteN(0); });
					} catch (e) { /* 静默 */ }
				};
				const start = () => { abortAll(); tickWait(); tickNote(); };
				start();
				waitTimer = setInterval(tickWait, HEADER_WAIT_MS);
				noteTimer = setInterval(tickNote, HEADER_NOTE_MS);
				const onVis = () => { if (!hidden()) start(); };
				try { if (typeof document !== "undefined" && document.addEventListener) document.addEventListener("visibilitychange", onVis); } catch (e) { /* 忽略 */ }
				return () => {
					genRef.current = gen + 1;   // 丢弃在途响应（generation）
					abortAll();
					try { clearInterval(waitTimer); } catch (e) { /* 忽略 */ }
					try { clearInterval(noteTimer); } catch (e) { /* 忽略 */ }
					try { clearTimeout(hintTimerRef.current); } catch (e) { /* 忽略 */ }
					try { if (typeof document !== "undefined" && document.removeEventListener) document.removeEventListener("visibilitychange", onVis); } catch (e) { /* 忽略 */ }
				};
			}, [sessionId, sid8]);
			const waiting = waitMs > 0;
			if (!waiting && !(noteN > 0)) return null;   // 正常态：整枚隐藏（不留灰点噪音）
			const isWait = waiting;
			const secs = Math.max(0, Math.round(waitMs / 1000));
			const label = isWait ? ("⏳ 整理中 " + secs + "s") : (noteN + " 句待整理");
			const title = isWait
				? ("记忆：正在写入检查点 " + secs + "s / 上限 120s，完成后本会话记忆会刷新")
				: ("记忆：本会话有 " + noteN + " 句笔记尚未整理进长期记忆，建议跑 /dream");
			const onClick = (e) => {
				try {
					if (typeof location !== "undefined" && location.protocol === "dsh-app:") {
						e && e.preventDefault && e.preventDefault();
						setHint(true);   // 桌面端：不导航，给 /memory-panel 指引（dsh-app 里 target=_blank 会被拦）
						try { clearTimeout(hintTimerRef.current); } catch (e2) { /* 忽略 */ }
						hintTimerRef.current = setTimeout(() => { try { setHint(false); } catch (e3) { /* 忽略 */ } }, 5000);
						return;
					}
					if (typeof window !== "undefined" && window.open) window.open("/dsh-memory/stats", "_blank", "noopener");
				} catch (err) { /* 静默 */ }
			};
			const style = {
				display: "inline-flex", alignItems: "center", gap: 4, justifyContent: "center",
				borderRadius: 999, padding: "0 8px", fontSize: 12, lineHeight: "18px",
				whiteSpace: "nowrap", userSelect: "none", fontVariantNumeric: "tabular-nums", cursor: "pointer",
				// 主题变量（浅/深色自适应）：等待=蓝 business、积压=黄 warn-label（DSH 专为文字场景准备，浅色下对比更稳）
				color: isWait ? "var(--dsw-alias-state-business-primary, #3b82f6)" : "var(--dsw-alias-state-warn-label, #b45309)",
				background: hovered ? "var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.20))" : "var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.14))",
				border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.28))",
				animation: isWait ? "dsh-memory-wait-breathe 1.6s ease-in-out infinite" : "none"
			};
			const capsule = react.createElement("span", {
				"data-dsh-memory-status": "1",
				"data-session-id": String(sessionId || ""),
				"data-mode": isWait ? "wait" : "note",
				title: title,
				"aria-label": title,
				onClick: onClick,
				onMouseEnter: () => setHovered(true),
				onMouseLeave: () => setHovered(false),
				style: style
			}, label);
			if (!hint) return capsule;
			return react.createElement("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
				capsule,
				react.createElement("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)", whiteSpace: "nowrap" } }, "请发 /memory-panel 打开")
			);
		}

		
		// ═══ [memory-ops-toast 2026-11-08] 记忆类工具操作语义化 Toast ═══
		//   数据源：GET /dsh-memory/ops.json?since=<ms>（host 内存环形缓冲，零 token 成本）。
		//   形态：shell.overlay（kind:"list"，frame-wide 浮层，与 chat quota 提示互不顶掉）+ Toast（holdMs 5000 + 默认 1000 淡出 = 6s）。
		//   防抖（严格）：合并键=工具名+成败；2s 窗口同类累加 ×N；同时只显示 1 条；队列上限 3（超丢最旧）；失败永不合并、永不丢弃。
		//   状态放模块作用域（单模块闭包，跨工具调用天然共享同一队列）。
		const OPS_POLL_MS = 2000;
		const OPS_QUEUE_MAX = 3;
		const OPS_MERGE_MS = 2000;
		const OPS_HOLD_MS = 5000;   // Toast holdMs；+ 默认 1000ms 淡出 = 整条 6s
		const OPS_ACTION = {
			memory_search: "查询记忆",
			memory_read: "读取记忆",
			memory_note: "写入笔记",
			memory_topics: "浏览主题树",
			session_search: "检索会话原文",
			memory_onboard: "记忆自检"
		};
		const opsQueue = [];           // 待显示：{key, tool, ok, base, count, at}
		const opsListeners = new Set();
		let opsActive = null;         // 正在显示的 item（同一时刻只 1 条）
		let opsPollTimer = null, opsPollCtrl = null, opsLastTs = 0, opsStarted = false;
		function opsEmit() { opsListeners.forEach((fn) => { try { fn(); } catch (e) { /* 忽略 */ } }); }
		function opsActionName(tool) { return OPS_ACTION[String(tool || "")] || "记忆操作"; }
		function opsBaseText(op) {
			const tool = String((op && op.tool) || "");
			const ok = !(op && op.ok === false);
			const summary = String((op && op.summary) || "").trim();
			// [4.5.21] 同质化退化熔断：连续中断超限 ⇒ 已停止自动重试（用户可见 Toast）
			if (tool === "deg-stop") return "⚠️ " + (summary || "同质化输出中断：已停止自动重试");
			if (!ok) return "❌ " + opsActionName(tool) + "失败" + (summary ? " · " + summary : "");
			if (tool === "memory_search") return "🔍 已查询记忆" + (summary ? " · " + summary : "");
			if (tool === "memory_read") return "📖 已读取" + (summary ? " " + summary : "");
			if (tool === "memory_note") return "📝 已写入笔记" + (summary ? " · " + summary : "");
			if (tool === "memory_topics") return "🗂 已浏览主题树";
			if (tool === "session_search") return "🔎 已检索会话原文";
			if (tool === "memory_onboard") return "⚙️ 记忆自检";
			return "🧠 记忆操作";
		}
		function opsItemText(it) { return it.count > 1 ? (it.base + " ×" + it.count) : it.base; }
		function opsTrim() {
			// 队列上限只约束成功条目；失败条目永不丢弃（可能超上限，属于有意为之）
			let okN = 0;
			for (const it of opsQueue) if (it.ok) okN += 1;
			while (okN > OPS_QUEUE_MAX) {
				const idx = opsQueue.findIndex((x) => x.ok);
				if (idx < 0) break;
				opsQueue.splice(idx, 1);
				okN -= 1;
			}
		}
		function opsPump() {
			if (opsActive || !opsQueue.length) return;
			opsActive = opsQueue.shift();
			opsEmit();
		}
		function opsDone() {
			opsActive = null;
			opsEmit();
			setTimeout(() => { try { opsPump(); } catch (e) { /* 忽略 */ } }, 120);   // 两条之间留一口气，避免视觉粘连
		}
		function opsEnqueue(op) {
			try {
				const tool = String((op && op.tool) || "");
				const ok = !(op && op.ok === false);
				const base = opsBaseText(op);
				const now = Date.now();
				if (!ok) {   // 失败：永远单独提示（不合并、不丢弃、不参与队列上限淘汰）
					opsQueue.push({ key: tool + "|err", tool: tool, ok: false, base: base, count: 1, at: now });
					opsPump();
					return;
				}
				const key = tool + "|ok";
				const mergeTarget = (opsActive && opsActive.key === key && (now - opsActive.at) <= OPS_MERGE_MS)
					? opsActive
					: (opsQueue.length && opsQueue[opsQueue.length - 1].key === key && (now - opsQueue[opsQueue.length - 1].at) <= OPS_MERGE_MS)
						? opsQueue[opsQueue.length - 1] : null;
				if (mergeTarget) {
					mergeTarget.count += 1;
					mergeTarget.at = now;
					opsEmit();
					return;
				}
				opsQueue.push({ key: key, tool: tool, ok: true, base: base, count: 1, at: now });
				opsTrim();
				opsPump();
			} catch (e) { /* 静默 */ }
		}
		function opsTick() {
			try {
				if (typeof document !== "undefined" && document.visibilityState === "hidden") return;   // 隐藏页暂停
				opsPollCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
				const ctrl = opsPollCtrl;
				fetch("/dsh-memory/ops.json?since=" + encodeURIComponent(String(opsLastTs)), { cache: "no-store", signal: ctrl ? ctrl.signal : undefined })
					.then((r) => (r && r.ok ? r.json() : null))
					.then((j) => {
						if (!j || j.ok !== true || !Array.isArray(j.ops)) return;
						for (const op of j.ops) {
							const ts = Number(op && op.ts) || 0;
							if (ts > opsLastTs) opsLastTs = ts;
							opsEnqueue(op);
						}
					})
					.catch(() => { /* 静默：旧版桌面端/无 webServer 一律无提示 */ });
			} catch (e) { /* 静默 */ }
		}
		function startOpsPolling() {
			if (opsStarted) return;
			opsStarted = true;
			if (!opsLastTs) opsLastTs = Date.now();   // 只看页面加载后的新操作（不把历史 50 条一次弹完）
			opsTick();
			opsPollTimer = setInterval(opsTick, OPS_POLL_MS);
			try {
				if (typeof document !== "undefined" && document.addEventListener) {
					document.addEventListener("visibilitychange", () => { if (document.visibilityState !== "hidden") opsTick(); });
				}
			} catch (e) { /* 忽略 */ }
		}
		function stopOpsPolling() {
			opsStarted = false;
			try { clearInterval(opsPollTimer); } catch (e) { /* 忽略 */ }
			opsPollTimer = null;
			try { opsPollCtrl && opsPollCtrl.abort(); } catch (e) { /* 忽略 */ }
			opsPollCtrl = null;
		}
		// shell.overlay（kind:"list"）：一次注册、常驻；队列里没东西时返回 null（不占位、不遮挡 chat）
		function MemoryOpsToast() {
			if (!primitives || typeof primitives.Toast !== "function") return null;
			const [item, setItem] = react.useState(opsActive);
			react.useEffect(() => {
				const fn = () => setItem(opsActive);
				opsListeners.add(fn);
				fn();
				return () => { opsListeners.delete(fn); };
			}, []);
			if (!item) return null;
			return react.createElement(primitives.Toast, {
				key: String(item.seq || item.at),
				text: opsItemText(item),
				holdMs: OPS_HOLD_MS,
				onDone: () => { opsDone(); }
			});
		}
	// [4.5.50] store / boundActions 必须声明在 __panelFactory 之前 ——
	//   否则 __panelGet() 里引用 store 会撞 TDZ（Cannot access 'store' before initialization）。
	const store = createMemoryStore();
	let boundActions = null;

	const __panelFactory = ((outerStore, panelInjected) => {
      // ═══════════════════════════════════════════════════════════════════════════
      // [4.5.50] 六分区记忆面板（原独立插件 @dsh-local/view-f1f34574… v1.1.0 原样搬入）
      //   用户口径：「两个插件整合进记忆插件吧」「保留基础设置作为第 7 个 Tab」
      //   源码零逻辑改动：仅把 factory 包裹改成命名函数 panelClientApply(ctx)。
      // ═══════════════════════════════════════════════════════════════════════════
      const React = react;   // 复用 dsh-memory 已 require 的 react
      const h = React.createElement

      /** Locale namespace owned by this plugin. */
      const NS = 'memory-panel'
      /** Panel id shared by the sidebar launcher and the main-area page. */
      const PANEL_ID = 'dsh-memory-panel'
      /** Read-only snapshot endpoint registered by the Host half. */
      const ENDPOINT = '/dsh-memory-panel/snapshot.json'
      /** Browser panel page served by the dsh-memory plugin. */
      const BROWSER_PANEL_PATH = '/dsh-memory/stats'
      /** Command that re-opens this panel from a session. */
      const PANEL_COMMAND = '/memory-panel'

      /** Simplified Chinese copy. */
      const zh = {
        panel: '记忆',
        title: '记忆主题库',
        subtitle: '本机 ~/.dsh/memory 的主题库概况、检查点、笔记与整合成本。只读展示，打开面板时读取一次。',
        refresh: '刷新',
        refreshing: '刷新中…',
        openBrowser: '在浏览器打开完整面板',
        copied: '已复制',
        copy: '复制',
        copyUrl: '复制面板 URL',
        copyCommand: '复制命令',
        search: '搜索',
        searchPlaceholder: '搜索主题或正文…',
        expand: '展开',
        collapse: '收起',
        empty: '暂无数据',
        loading: '正在读取记忆库…',
        rowMeta: '{time} · {chars} 字',
        errorTitle: '读取失败',
        errorRetry: '重试',
        unavailableDatabaseMissing: '没有找到主题库文件 ~/.dsh/memory/.memtopic/mem.db。',
        unavailableSqliteUnavailable: '当前运行环境不支持读取 SQLite 主题库。',
        unavailableDatabaseUnreadable: '主题库无法打开，可能正被其他进程占用。',
        unavailableDatabaseBusy: '主题库正忙（数据库被锁定），请稍后重试。',
        unavailableQueryFailed: '主题库查询失败。',
        unavailableInternal: '面板内部错误。',
        unavailableUnknown: '记忆库当前不可用。',
        noticeTopicDbOff: '主题库模式已关闭，这里没有可展示的主题数据。',
        noticeDbError: '主题库读取失败（{code}），检查点与笔记暂不可用。',
        updatedAt: '更新于 {time}',
        footnoteStats: '主题库口径来自 stats.json（有效口径）；检查点计数由 DB 直读。',
        footnoteDb: '直读 DB（物理口径，未扣墓碑）；检查点计数由 DB 直读。',
        tabOverview: '概览',
        tabTopics: '主题库',
        tabCheckpoints: '检查点',
        tabNotes: '笔记',
        tabCost: '整合与成本',
        tabTools: '工具',
      tabSettings: '设置',
        ovTopics: '主题',
        ovSentences: '有效句',
        ovCheckpointTopics: '检查点主题',
        ovNoteTopics: '笔记主题',
        ovUnrefined: '未提炼',
        ovReview: '待审',
        dbRead: 'DB 直读',
        sourceStats: '口径：stats.json',
        sourceDb: '口径：DB 直读',
        healthTitle: '健康',
        healthOk: '正常',
        healthWarn: '关注',
        healthBad: '异常',
        healthGlobal: 'global.md',
        healthIndex: 'index.md',
        healthDangling: '悬空指针',
        healthStuck: '超限滞留',
        healthUpgrade: '升级状态',
        healthNone: '无',
        dreamTitle: 'dream 整合',
        dreamLastSuccess: '上次成功',
        dreamLastIntegrate: '上次整合',
        dreamNextDue: '下次到期',
        dreamDueIn: '还有 {days} 天',
        dreamOverdue: '已到期',
        dreamBusy: '在途',
        dreamIdle: '空闲',
        dreamInFlight: '在途进度',
        dreamProgress: '{status} · {steps} 步 · {minutes} 分钟',
        dreamNever: '从未',
        tpByState: '状态分布',
        stateActive: '活跃',
        stateDormant: '休眠',
        stateDraft: '草稿',
        stateArchived: '归档',
        stateNeedsReview: '待审',
        tpEffective: '有效',
        tpDetails: '明细',
        tpUnmapped: '未归类',
        tpSystem: '系统主题',
        tpLines: 'Top 工作区线',
        tpLinesHint: '按主题数排序，展示前 8 条工作区线。',
        tpOverLimit: '超限主题',
        tpOverLimitHint: '按本档上限判定：主 9000 / 明细 40000 / 索引 200000。',
        tpOverLimitEmpty: '没有超限主题。',
        tpReview: '待审队列',
        tpReviewEmpty: '没有待审主题。',
        tierMain: '主',
        tierDetail: '明细',
        tierIndex: '索引',
        tpChars: '{chars} 字',
        tpDays: '{days} 天',
        tpTopicsCount: '{count} 主题',
        tpExpand: '展开摘录',
        cpTitle: '会话检查点',
        cpHint: '上下文压缩时写入的「本次目标 / 下一步行动」，按工作区分组，点开看单条全文。',
        cpEmpty: '还没有会话检查点。',
        cpCount: '{count} 条',
        cpCopy: '复制全文',
        ntTitle: '会话笔记',
        ntHint: '会话中记下的原话、观察与精确字面量，黄点表示尚未提炼。',
        ntEmpty: '还没有会话笔记。',
        ntUnrefined: '未提炼',
        dcTitle: '整合与成本',
        dcLastRound: '最近一轮',
        dcStatus: '状态',
        dcSteps: '步数',
        dcElapsed: '耗时',
        dcSummary: '摘要',
        dcHealth: '健康',
        dcNextDue: '下次到期',
        dcRetryIn: '失败重试倒计时',
        dcRetryNone: '无失败重试',
        dcTokens: 'tokens',
        dcByKind: '逐项成本',
        dcByKindHint: '只取 stats.json.cost；host 类用 today.realMain / realSub 口径。',
        dcDaily: '近 7 天',
        dcToday: '今日',
        dcCumulative: '累计',
        dcTurns: '{n} 轮',
        dcTurnsLabel: '轮次',
        dcKindEmpty: '暂无成本记录。',
        dcMinutes: '{n} 分钟',
        dcNoSummary: '（本轮没有摘要）',
        dcOk: '成功',
        dcFailed: '失败',
        dcRetryCount: '重试',
        dcAvgDur: '平均耗时',
        dcInjected: '注入字符',
        dcEstTokens: '估算 tokens',
        dcCacheRead: '缓存读取',
        dcChars: '字符',
        dcWritten: '写入',
        dcResultChars: '结果字符',
        dcBytes: '字节',
        dcCalls: '调用',
        dcMiss: '未命中',
        dcBeforeAfter: '{before} → {after} 字',
        toolsTitle: '工具',
        toolsBrowser: '浏览器完整面板',
        toolsBrowserHint: '在浏览器打开 {path}：完整统计、文档用量与知识图谱区块。',
        toolsCommand: '命令',
        toolsCommandHint: '在会话里执行 {command} 可直接打开本面板。',
        toolsGraph: '知识图谱',
        toolsGraphHint: '知识图谱在 {path} 页内区块；原始数据：/dsh-memory/graph.json。',
        toolsEvents: '最近事件',
        toolsEventsHint: '仅展示最近 20 条事件（type / 时间 / 摘要）。',
        toolsEventsEmpty: '暂无事件。',
        toolsRefreshHint: '数据有 30 秒缓存，点「刷新」强制重读。',
      }

      /** English copy. */
      const en = {
        panel: 'Memory',
        title: 'Memory topic library',
        subtitle:
          'Topic totals, session checkpoints, notes and dream cost from ~/.dsh/memory. Read-only, loaded once each time the panel opens.',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        openBrowser: 'Open full panel in browser',
        copied: 'Copied',
        copy: 'Copy',
        copyUrl: 'Copy panel URL',
        copyCommand: 'Copy command',
        search: 'Search',
        searchPlaceholder: 'Search topics or text…',
        expand: 'Expand',
        collapse: 'Collapse',
        empty: 'No data',
        loading: 'Reading the memory library…',
        rowMeta: '{time} · {chars} chars',
        errorTitle: 'Could not read the memory library',
        errorRetry: 'Retry',
        unavailableDatabaseMissing: 'No topic database at ~/.dsh/memory/.memtopic/mem.db.',
        unavailableSqliteUnavailable: 'This runtime cannot read a SQLite topic database.',
        unavailableDatabaseUnreadable: 'The topic database could not be opened; another process may hold it.',
        unavailableDatabaseBusy: 'The topic database is busy (locked); try again shortly.',
        unavailableQueryFailed: 'The topic database query failed.',
        unavailableInternal: 'Internal panel error.',
        unavailableUnknown: 'The memory library is unavailable.',
        noticeTopicDbOff: 'Topic-database mode is off, so there is no topic data to show.',
        noticeDbError: 'The topic database could not be read ({code}); checkpoints and notes are unavailable.',
        updatedAt: 'Updated {time}',
        footnoteStats: 'Topic totals come from stats.json (effective counts); checkpoint counts are read straight from the DB.',
        footnoteDb: 'Read straight from the DB (physical counts, tombstones included); checkpoint counts likewise.',
        tabOverview: 'Overview',
        tabTopics: 'Topics',
        tabCheckpoints: 'Checkpoints',
        tabNotes: 'Notes',
        tabCost: 'Dream & cost',
        tabTools: 'Tools',
      tabSettings: 'Settings',
        ovTopics: 'Topics',
        ovSentences: 'Effective sentences',
        ovCheckpointTopics: 'Checkpoint topics',
        ovNoteTopics: 'Note topics',
        ovUnrefined: 'Unrefined',
        ovReview: 'Needs review',
        dbRead: 'DB read',
        sourceStats: 'source: stats.json',
        sourceDb: 'source: DB read',
        healthTitle: 'Health',
        healthOk: 'OK',
        healthWarn: 'Watch',
        healthBad: 'Problem',
        healthGlobal: 'global.md',
        healthIndex: 'index.md',
        healthDangling: 'Dangling pointers',
        healthStuck: 'Over-limit stuck',
        healthUpgrade: 'Upgrade',
        healthNone: 'none',
        dreamTitle: 'Dream integrate',
        dreamLastSuccess: 'Last success',
        dreamLastIntegrate: 'Last run',
        dreamNextDue: 'Next due',
        dreamDueIn: 'in {days} day(s)',
        dreamOverdue: 'overdue',
        dreamBusy: 'running',
        dreamIdle: 'idle',
        dreamInFlight: 'In flight',
        dreamProgress: '{status} · {steps} steps · {minutes} min',
        dreamNever: 'never',
        tpByState: 'State distribution',
        stateActive: 'active',
        stateDormant: 'dormant',
        stateDraft: 'draft',
        stateArchived: 'archived',
        stateNeedsReview: 'needs review',
        tpEffective: 'Effective',
        tpDetails: 'Details',
        tpUnmapped: 'Unmapped',
        tpSystem: 'System topics',
        tpLines: 'Top workspace lines',
        tpLinesHint: 'Sorted by topic count; the first 8 lines are shown.',
        tpOverLimit: 'Over-limit topics',
        tpOverLimitHint: 'Judged per tier: main 9000 / detail 40000 / index 200000.',
        tpOverLimitEmpty: 'No over-limit topics.',
        tpReview: 'Review queue',
        tpReviewEmpty: 'No topics waiting for review.',
        tierMain: 'main',
        tierDetail: 'detail',
        tierIndex: 'index',
        tpChars: '{chars} chars',
        tpDays: '{days} d',
        tpTopicsCount: '{count} topics',
        tpExpand: 'Show excerpt',
        cpTitle: 'Session checkpoints',
        cpHint:
          'Goals and next steps written when context compacts. Grouped by workspace; open a row for its full text.',
        cpEmpty: 'No session checkpoints yet.',
        cpCount: '{count} items',
        cpCopy: 'Copy full text',
        ntTitle: 'Session notes',
        ntHint: 'Quotes, observations and exact literals captured during sessions. A yellow dot means unrefined.',
        ntEmpty: 'No session notes yet.',
        ntUnrefined: 'Unrefined',
        dcTitle: 'Dream & cost',
        dcLastRound: 'Latest round',
        dcStatus: 'Status',
        dcSteps: 'Steps',
        dcElapsed: 'Elapsed',
        dcSummary: 'Summary',
        dcHealth: 'Health',
        dcNextDue: 'Next due',
        dcRetryIn: 'Retry countdown',
        dcRetryNone: 'No failed retry pending',
        dcTokens: 'tokens',
        dcByKind: 'Cost by kind',
        dcByKindHint: 'stats.json.cost only; host rows use today.realMain / realSub.',
        dcDaily: 'Last 7 days',
        dcToday: 'Today',
        dcCumulative: 'Cumulative',
        dcTurns: '{n} turns',
        dcTurnsLabel: 'Turns',
        dcKindEmpty: 'No cost records yet.',
        dcMinutes: '{n} min',
        dcNoSummary: '(no summary for this round)',
        dcOk: 'ok',
        dcFailed: 'failed',
        dcRetryCount: 'retry',
        dcAvgDur: 'avg duration',
        dcInjected: 'injected chars',
        dcEstTokens: 'est tokens',
        dcCacheRead: 'cache read',
        dcChars: 'chars',
        dcWritten: 'written',
        dcResultChars: 'result chars',
        dcBytes: 'bytes',
        dcCalls: 'calls',
        dcMiss: 'miss',
        dcBeforeAfter: '{before} → {after} chars',
        toolsTitle: 'Tools',
        toolsBrowser: 'Full browser panel',
        toolsBrowserHint: 'Open {path} in a browser for full stats, document usage and the knowledge-graph block.',
        toolsCommand: 'Command',
        toolsCommandHint: 'Run {command} in a session to open this panel.',
        toolsGraph: 'Knowledge graph',
        toolsGraphHint: 'The knowledge graph is a block on {path}; raw data: /dsh-memory/graph.json.',
        toolsEvents: 'Recent events',
        toolsEventsHint: 'Only the last 20 events (type / time / detail) are shown.',
        toolsEventsEmpty: 'No events yet.',
        toolsRefreshHint: 'Data is cached for 30 seconds; press Refresh to force a re-read.',
      }

      /** Component-scoped stylesheet; every colour comes from the host theme. */
      const CSS = [
        '.dshmp-page{width:100%;height:100%;min-height:0;display:flex;overflow:hidden;',
        'color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px;line-height:1.6}',
        '.dshmp-scroll{flex:1;min-height:0;overflow:auto;scrollbar-gutter:stable}',
        '.dshmp-content{max-width:1080px;margin:0 auto;padding:0 clamp(16px,4vw,40px) 48px}',
        '.dshmp-heading{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:12px;',
        'padding-top:28px;margin-bottom:16px}',
        '[data-platform=darwin] .dshmp-heading{padding-top:calc(28px + var(--dsh-frame-top-clearance,0px))}',
        '.dshmp-headingText{min-width:0;flex:1 1 320px}',
        '.dshmp-heading h1{margin:0;font-size:20px;font-weight:500;line-height:28px}',
        '.dshmp-subtitle{margin:6px 0 0;max-width:70ch;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:21px}',
        '.dshmp-actions{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:8px}',
        '.dshmp-button{height:32px;padding:0 14px;border-radius:16px;border:.5px solid var(--dsw-alias-border-l3);',
        'background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;',
        'cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap}',
        '.dshmp-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l2)}',
        '.dshmp-button:disabled{color:var(--dsw-alias-label-caption);cursor:default}',
        '.dshmp-button:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
        '.dshmp-button--small{height:26px;padding:0 10px;font-size:12px;border-radius:13px}',
        '.dshmp-tabs{display:flex;flex-wrap:wrap;gap:4px;padding:4px;margin:0 0 20px;border-radius:12px;',
        'background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l3)}',
        '.dshmp-tab{flex:0 0 auto;height:30px;padding:0 12px;border:0;border-radius:9px;background:transparent;',
        'color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:30px;cursor:pointer;',
        'display:inline-flex;align-items:center;gap:6px}',
        '.dshmp-tab:hover{background:var(--dsw-alias-interactive-bg-hover)}',
        '.dshmp-tab[aria-selected=true]{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);',
        'box-shadow:0 0 0 .5px var(--dsw-alias-border-l3)}',
        '.dshmp-tab:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
        '.dshmp-tabCount{font-size:11px;color:var(--dsw-alias-label-caption);font-variant-numeric:tabular-nums}',
        '.dshmp-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(136px,1fr));gap:10px;margin-bottom:20px}',
        '.dshmp-stat{border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;padding:12px 14px;',
        'background:var(--dsw-alias-bg-layer-1)}',
        '.dshmp-statValue{font-size:22px;font-weight:500;line-height:30px;font-variant-numeric:tabular-nums}',
        '.dshmp-statLabel{margin-top:2px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px}',
        '.dshmp-statHint{margin-top:2px;color:var(--dsw-alias-label-caption);font-size:11px;line-height:16px}',
        '.dshmp-card{border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;padding:14px 16px;',
        'background:var(--dsw-alias-bg-layer-1);min-width:0}',
        '.dshmp-card + .dshmp-card{margin-top:12px}',
        '.dshmp-cardHead{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px}',
        '.dshmp-cardTitle{margin:0;font-size:14px;font-weight:500;line-height:22px;display:flex;align-items:center;gap:8px}',
        '.dshmp-cardHint{margin:0 0 10px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px}',
        '.dshmp-cols{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;align-items:start}',
        '@media(min-width:900px){.dshmp-cols{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}',
        '.dshmp-cols > .dshmp-card + .dshmp-card{margin-top:0}',
        '.dshmp-badge{display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 8px;border-radius:10px;',
        'font-size:11px;line-height:20px;font-weight:500;white-space:nowrap;',
        'background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}',
        '.dshmp-badge--ok{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-success-primary)}',
        '.dshmp-badge--ok{background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent)}',
        '.dshmp-badge--warn{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary)}',
        '.dshmp-badge--warn{background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent)}',
        '.dshmp-badge--bad{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary)}',
        '.dshmp-badge--bad{background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent)}',
        '.dshmp-badge--info{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-business-primary)}',
        '.dshmp-badge--info{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)}',
        '.dshmp-badge--idle{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary)}',
        '.dshmp-dot{width:6px;height:6px;border-radius:50%;background:currentColor;display:inline-block;flex:none}',
        '.dshmp-kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;font-size:12px;line-height:20px}',
        '.dshmp-kv dt{color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
        '.dshmp-kv dd{margin:0;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
        '.dshmp-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;',
        'font-variant-numeric:tabular-nums}',
        '.dshmp-bar{display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--dsw-alias-bg-layer-2)}',
        '.dshmp-bar > span{display:block;height:100%}',
        '.dshmp-legend{display:flex;flex-wrap:wrap;gap:10px;margin-top:8px;font-size:12px;color:var(--dsw-alias-label-tertiary)}',
        '.dshmp-legendItem{display:inline-flex;align-items:center;gap:6px}',
        '.dshmp-legendSwatch{width:8px;height:8px;border-radius:2px;display:inline-block}',
        '.dshmp-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}',
        '.dshmp-row{display:flex;flex-direction:column;gap:2px}',
        '.dshmp-rowButton{width:100%;display:flex;flex-direction:column;gap:2px;text-align:left;background:0 0;border:0;',
        'border-radius:8px;padding:8px 10px;font:inherit;color:inherit;cursor:pointer}',
        '.dshmp-rowButton:hover{background:var(--dsw-alias-interactive-bg-hover)}',
        '.dshmp-rowButton:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
        '.dshmp-rowHead{display:flex;align-items:baseline;justify-content:space-between;gap:12px;width:100%}',
        '.dshmp-rowTopic{min-width:0;font-weight:500;line-height:22px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
        'display:flex;align-items:center;gap:6px}',
        '.dshmp-rowMeta{flex:none;color:var(--dsw-alias-label-caption);font-size:12px;line-height:20px;',
        'font-variant-numeric:tabular-nums}',
        '.dshmp-rowPreview{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:21px;overflow-wrap:anywhere}',
        '.dshmp-body{margin:2px 0 10px;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);',
        'color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;',
        'font-size:12px;line-height:1.75;white-space:pre-wrap;overflow-wrap:anywhere;max-height:420px;overflow:auto}',
        '.dshmp-bodyBar{display:flex;justify-content:flex-end;gap:8px;margin:2px 0 6px}',
        '.dshmp-group{margin-bottom:14px}',
        '.dshmp-groupHead{display:flex;align-items:baseline;justify-content:space-between;gap:10px;',
        'padding:4px 10px;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;',
        'border-bottom:.5px solid var(--dsw-alias-border-l3);margin-bottom:2px}',
        '.dshmp-searchRow{display:flex;align-items:center;gap:8px;margin:0 0 10px}',
        '.dshmp-search{flex:1 1 auto;min-width:0;height:30px;padding:0 12px;border-radius:15px;',
        'border:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base);',
        'color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}',
        '.dshmp-search::placeholder{color:var(--dsw-alias-label-caption)}',
        '.dshmp-search:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
        '.dshmp-empty{padding:14px 10px;color:var(--dsw-alias-label-tertiary);font-size:13px}',
        '.dshmp-state{padding:64px 20px;text-align:center;color:var(--dsw-alias-label-tertiary)}',
        '.dshmp-stateTitle{margin:0 0 8px;font-size:14px;font-weight:400;color:var(--dsw-alias-label-secondary)}',
        '.dshmp-stateText{margin:0 0 16px;font-size:13px;line-height:21px;overflow-wrap:anywhere}',
        '.dshmp-notice{margin:0 0 16px;padding:10px 14px;border-radius:8px;background:var(--dsw-alias-bg-layer-1);',
        'color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px}',
        '.dshmp-footer{margin-top:8px;color:var(--dsw-alias-label-caption);font-size:12px;line-height:20px}',
        '.dshmp-chart{display:flex;align-items:flex-end;gap:6px;height:96px;padding:6px 0 0}',
        '.dshmp-chartCol{flex:1 1 0;min-width:0;display:flex;flex-direction:column;justify-content:flex-end;',
        'align-items:center;gap:4px;height:100%}',
        '.dshmp-chartBar{width:100%;max-width:36px;border-radius:4px 4px 0 0;min-height:2px;',
        'background:var(--dsw-alias-state-business-primary);opacity:.85}',
        '.dshmp-chartLabel{font-size:10px;line-height:14px;color:var(--dsw-alias-label-caption);white-space:nowrap}',
        '.dshmp-costRow{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border-radius:8px}',
        '.dshmp-costRow:nth-child(odd){background:var(--dsw-alias-bg-layer-2)}',
        '.dshmp-costHead{display:flex;align-items:baseline;justify-content:space-between;gap:10px}',
        '.dshmp-costKind{font-weight:500;font-size:13px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dshmp-costValue{flex:none;font-size:13px;font-variant-numeric:tabular-nums}',
        '.dshmp-costMeta{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.dshmp-events{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}',
        '.dshmp-event{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border-radius:8px;',
        'background:var(--dsw-alias-bg-layer-2);font-size:12px;line-height:18px}',
        '.dshmp-eventTime{flex:none;color:var(--dsw-alias-label-caption);font-variant-numeric:tabular-nums}',
        '.dshmp-eventDetail{min-width:0;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
        '.dshmp-linkRow{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px}',
        '.dshmp-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;',
        'padding:2px 6px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);overflow-wrap:anywhere}',
        '.dshmp-icon{flex:none;display:inline-block;vertical-align:-2px}',
        '@media(max-width:720px){.dshmp-tabs{gap:2px}.dshmp-tab{padding:0 9px}.dshmp-content{padding-bottom:32px}}',
      ].join('')

      /**
       * Interpolate `{name}` placeholders.
       * @param {string} template - copy template.
       * @param {object} [vars] - values.
       * @returns {string} rendered text.
       */
      function formatTemplate(template, vars) {
        let text = typeof template === 'string' ? template : ''
        const values = vars || {}
        for (const key of Object.keys(values)) {
          text = text.split(`{${key}}`).join(String(values[key]))
        }
        return text
      }

      /**
       * Build a translator bound to the plugin dictionaries.
       * @param {Function} [injected] - host-provided `props.t`.
       * @returns {Function} `t(key, vars)`.
       */
      function makeTranslator(injected) {
        if (typeof injected === 'function') return injected
        return (key, vars) => formatTemplate(zh[key] == null ? key : zh[key], vars)
      }

      /**
       * Group digits for a count.
       * @param {number} value - raw count.
       * @returns {string} display text.
       */
      function formatCount(value) {
        const number = Number(value)
        if (!Number.isFinite(number)) return '0'
        return number.toLocaleString()
      }

      /**
       * Compact token count (`1.2M` / `34.5k`).
       * @param {number} value - raw count.
       * @returns {string} display text.
       */
      function formatTokens(value) {
        const number = Number(value)
        if (!Number.isFinite(number) || number === 0) return '0'
        if (Math.abs(number) >= 1e6) return `${(number / 1e6).toFixed(2)}M`
        if (Math.abs(number) >= 1e3) return `${(number / 1e3).toFixed(1)}k`
        return String(number)
      }

      /**
       * Render an epoch millisecond timestamp as local `YYYY-MM-DD HH:mm`.
       * @param {number} value - epoch milliseconds.
       * @returns {string} display text.
       */
      function formatTime(value) {
        const stamp = Number(value)
        if (!Number.isFinite(stamp) || stamp <= 0) return '—'
        const date = new Date(stamp)
        const pad = (part) => String(part).padStart(2, '0')
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
      }

      /**
       * Render an epoch millisecond timestamp as local `MM-DD`.
       * @param {string} dateKey - `YYYY-MM-DD` key.
       * @returns {string} display text.
       */
      function formatDayKey(dateKey) {
        const text = String(dateKey || '')
        return text.length >= 10 ? text.slice(5) : text
      }

      /**
       * Render a millisecond duration.
       * @param {number} value - milliseconds.
       * @returns {string} display text.
       */
      function formatDuration(value) {
        const number = Number(value)
        if (!Number.isFinite(number) || number <= 0) return '—'
        if (number >= 60000) return `${(number / 60000).toFixed(1)} min`
        return `${(number / 1000).toFixed(1)} s`
      }

      /**
       * Render minutes with one decimal at most.
       * @param {number} value - minutes.
       * @returns {string} display text.
       */
      function formatMinutes(value) {
        const number = Number(value)
        if (!Number.isFinite(number) || number <= 0) return '0'
        return number >= 10 ? String(Math.round(number)) : number.toFixed(1)
      }

      /**
       * Collapse one stored sentence into a single preview line, skipping Markdown headings.
       * @param {string} body - stored sentence text.
       * @returns {string} preview text.
       */
      function previewText(body) {
        const text = typeof body === 'string' ? body : ''
        const lines = text.split('\n')
        let fallback = ''
        for (const raw of lines) {
          const line = raw.trim()
          if (line === '') continue
          if (fallback === '') fallback = line
          if (line.startsWith('#') || line.startsWith('|') || line.startsWith('```')) continue
          return shorten(line)
        }
        return shorten(fallback)
      }

      /**
       * Strip list markers, collapse whitespace and clamp the preview length.
       * @param {string} line - source line.
       * @returns {string} preview text.
       */
      function shorten(line) {
        const cleaned = String(line || '')
          .replace(/^[-*>]\s+/, '')
          .replace(/\s+/g, ' ')
          .trim()
        return cleaned.length > 180 ? `${cleaned.slice(0, 180)}…` : cleaned
      }

      /**
       * Copy text to the clipboard (async API with a synchronous fallback).
       * @param {string} text - text to copy.
       * @returns {Promise<boolean>} whether the copy is believed to have worked.
       */
      function copyToClipboard(text) {
        const fallback = () => {
          try {
            const area = document.createElement('textarea')
            area.value = text
            area.setAttribute('readonly', 'readonly')
            area.style.position = 'fixed'
            area.style.top = '-1000px'
            area.style.opacity = '0'
            document.body.appendChild(area)
            area.select()
            const ok = document.execCommand('copy')
            document.body.removeChild(area)
            return ok
          } catch {
            return false
          }
        }
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            return navigator.clipboard
              .writeText(text)
              .then(() => true)
              .catch(() => fallback())
          }
        } catch {
          return Promise.resolve(fallback())
        }
        return Promise.resolve(fallback())
      }

      /**
       * Absolute URL of the browser panel page.
       * @returns {string} URL.
       */
      function browserPanelUrl() {
        try {
          const origin = window && window.location ? String(window.location.origin || '') : ''
          if (origin && origin !== 'null') return origin + BROWSER_PANEL_PATH
        } catch {
          /* fall through */
        }
        return BROWSER_PANEL_PATH
      }

      /**
       * Tiny inline icon set.
       * @param {{ name: string, size?: number }} props - icon request.
       * @returns {import('react').ReactElement} svg icon.
       */
      function Icon({ name, size }) {
        const dimension = Number(size) || 14
        const paths = {
          overview: ['M2.5 2.5h4.4v4.4H2.5z', 'M9.1 2.5h4.4v4.4H9.1z', 'M2.5 9.1h4.4v4.4H2.5z', 'M9.1 9.1h4.4v4.4H9.1z'],
          topics: ['M2.5 4.2 8 1.8l5.5 2.4L8 6.6z', 'M2.5 8 8 10.4 13.5 8', 'M2.5 11.4 8 13.8l5.5-2.4'],
          checkpoints: ['M4 2.5v11', 'M4 3.2h7.4l-1.7 2.4 1.7 2.4H4'],
          notes: ['M3 2.5h10v11H3z', 'M5.2 5.4h5.6', 'M5.2 7.8h5.6', 'M5.2 10.2h3.4'],
          cost: ['M3 13V7', 'M6.3 13V4', 'M9.6 13V8.4', 'M12.9 13V2.5'],
          tools: ['M9.6 2.6a3 3 0 0 0-3.9 3.9L2.6 9.6l1.9 1.9 3.1-3.1a3 3 0 0 0 3.9-3.9l-1.6 1.6-1.4-.5-.5-1.4z'],
          refresh: ['M13.2 8a5.2 5.2 0 1 1-1.6-3.7', 'M13.4 2.6v3.2h-3.2'],
          copy: ['M5.5 5.5h7.6v7.6H5.5z', 'M10.5 5.5V2.9H2.9v7.6h2.6'],
          link: ['M6.2 9.8 9.8 6.2', 'M7.4 4.6l1.2-1.2a2.6 2.6 0 0 1 3.6 3.6l-1.2 1.2', 'M8.6 11.4l-1.2 1.2a2.6 2.6 0 0 1-3.6-3.6l1.2-1.2'],
          search: ['M7.2 2.8a4.4 4.4 0 1 0 0 8.8 4.4 4.4 0 0 0 0-8.8z', 'M10.5 10.5 13.6 13.6'],
          chevron: ['M5.6 3.8 9.8 8l-4.2 4.2'],
        }
        const strokes = paths[name] || paths.notes
        return h(
          'svg',
          {
            className: 'dshmp-icon',
            width: dimension,
            height: dimension,
            viewBox: '0 0 16 16',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.25,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
            focusable: 'false',
          },
          strokes.map((d, index) => h('path', { key: index, d })),
        )
      }

      /**
       * One badge.
       * @param {{ tone?: string, children?: any }} props - badge content.
       * @returns {import('react').ReactElement} badge.
       */
      function Badge({ tone, children }) {
        return h('span', { className: `dshmp-badge dshmp-badge--${tone || 'idle'}` }, children)
      }

      /**
       * One summary figure.
       * @param {{ value: any, label: string, hint?: string }} props - figure, caption, footnote.
       * @returns {import('react').ReactElement} card.
       */
      function StatCard({ value, label, hint }) {
        return h(
          'div',
          { className: 'dshmp-stat' },
          h('div', { className: 'dshmp-statValue' }, value),
          h('div', { className: 'dshmp-statLabel' }, label),
          hint ? h('div', { className: 'dshmp-statHint' }, hint) : null,
        )
      }

      /**
       * Copy button with a transient "copied" label.
       * @param {{ text: string, label?: string, t: Function, small?: boolean }} props - copy target.
       * @returns {import('react').ReactElement} button.
       */
      function CopyButton({ text, label, t, small }) {
        const [copied, setCopied] = React.useState(false)
        const timer = React.useRef(null)
        React.useEffect(
          () => () => {
            if (timer.current) clearTimeout(timer.current)
          },
          [],
        )
        const onClick = () => {
          copyToClipboard(String(text == null ? '' : text)).then((ok) => {
            if (!ok) return
            setCopied(true)
            if (timer.current) clearTimeout(timer.current)
            timer.current = setTimeout(() => setCopied(false), 1600)
          })
        }
        return h(
          'button',
          {
            type: 'button',
            className: `dshmp-button${small ? ' dshmp-button--small' : ''}`,
            onClick,
            title: label || t('copy'),
          },
          h(Icon, { name: 'copy' }),
          copied ? t('copied') : label || t('copy'),
        )
      }

      /**
       * Search input.
       * @param {{ value: string, onChange: Function, t: Function }} props - search state.
       * @returns {import('react').ReactElement} search row.
       */
      function SearchRow({ value, onChange, t }) {
        return h(
          'div',
          { className: 'dshmp-searchRow' },
          h(Icon, { name: 'search', size: 13 }),
          h('input', {
            className: 'dshmp-search',
            type: 'search',
            value,
            placeholder: t('searchPlaceholder'),
            'aria-label': t('search'),
            onChange: (event) => onChange(event.target.value),
          }),
        )
      }

      /**
       * One expandable checkpoint/note row.
       * @param {{ item: object, expanded: boolean, onToggle: Function, t: Function, showUnrefined?: boolean }} props - row state.
       * @returns {import('react').ReactElement} list item.
       */
      function ItemRow({ item, expanded, onToggle, t, showUnrefined }) {
        const bodyId = `dshmp-body-${item.id}`
        const unrefined = showUnrefined && item.unrefined
        return h(
          'li',
          { className: 'dshmp-row' },
          h(
            'button',
            {
              type: 'button',
              className: 'dshmp-rowButton',
              'aria-expanded': expanded,
              'aria-controls': bodyId,
              onClick: () => onToggle(item.id),
            },
            h(
              'span',
              { className: 'dshmp-rowHead' },
              h(
                'span',
                { className: 'dshmp-rowTopic' },
                unrefined
                  ? h('span', {
                      className: 'dshmp-dot',
                      style: { color: 'var(--dsw-alias-state-warn-primary)' },
                      title: t('ntUnrefined'),
                    })
                  : null,
                item.topic,
              ),
              h(
                'span',
                { className: 'dshmp-rowMeta' },
                t('rowMeta', { time: formatTime(item.at), chars: formatCount(item.chars) }),
              ),
            ),
            h('span', { className: 'dshmp-rowPreview' }, previewText(item.body)),
          ),
          expanded
            ? h(
                React.Fragment,
                null,
                h('div', { className: 'dshmp-bodyBar' }, h(CopyButton, { text: item.body, label: t('cpCopy'), t, small: true })),
                h('div', { className: 'dshmp-body', id: bodyId }, item.body),
              )
            : null,
        )
      }

      /**
       * Checkpoint/note list with search, optional workspace grouping and row expansion.
       * @param {object} props - section state.
       * @returns {import('react').ReactElement} section.
       */
      function ItemSection({ title, hint, items, emptyText, t, groupByWorkspace, showUnrefined, iconName }) {
        const [query, setQuery] = React.useState('')
        const [openId, setOpenId] = React.useState(null)
        const filtered = React.useMemo(() => {
          const needle = String(query || '').trim().toLowerCase()
          const list = Array.isArray(items) ? items : []
          if (!needle) return list
          return list.filter((item) => {
            const haystack = `${item.topic || ''}\n${item.ws || ''}\n${item.body || ''}`.toLowerCase()
            return haystack.indexOf(needle) >= 0
          })
        }, [items, query])
        const groups = React.useMemo(() => {
          if (!groupByWorkspace) return [{ key: '', items: filtered }]
          const map = new Map()
          for (const item of filtered) {
            const key = String(item.ws || '—')
            if (!map.has(key)) map.set(key, [])
            map.get(key).push(item)
          }
          return [...map.entries()].map(([key, list]) => ({ key, items: list }))
        }, [filtered, groupByWorkspace])
        const toggle = (id) => setOpenId((current) => (current === id ? null : id))
        return h(
          'section',
          { className: 'dshmp-card' },
          h(
            'div',
            { className: 'dshmp-cardHead' },
            h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: iconName || 'notes' }), title),
            h(Badge, { tone: 'idle' }, t('cpCount', { count: formatCount(filtered.length) })),
          ),
          h('p', { className: 'dshmp-cardHint' }, hint),
          h(SearchRow, { value: query, onChange: setQuery, t }),
          filtered.length === 0
            ? h('div', { className: 'dshmp-empty' }, emptyText)
            : groups.map((group) =>
                h(
                  'div',
                  { className: 'dshmp-group', key: group.key || 'all' },
                  group.key
                    ? h(
                        'div',
                        { className: 'dshmp-groupHead' },
                        h('span', null, group.key),
                        h('span', { className: 'dshmp-mono' }, formatCount(group.items.length)),
                      )
                    : null,
                  h(
                    'ul',
                    { className: 'dshmp-list' },
                    group.items.map((item) =>
                      h(ItemRow, {
                        key: item.id,
                        item,
                        expanded: openId === item.id,
                        onToggle: toggle,
                        t,
                        showUnrefined,
                      }),
                    ),
                  ),
                ),
              ),
        )
      }

      /**
       * Health tone of the snapshot.
       * @param {object} data - snapshot.
       * @returns {'ok' | 'warn' | 'bad'} tone.
       */
      function healthTone(data) {
        if (!data || data.ok !== true || data.dbError) return 'bad'
        const health = data.health || {}
        const globalDoc = health.global || {}
        const indexDoc = health.index || {}
        const dream = data.dream || {}
        if (Number(globalDoc.chars) > Number(globalDoc.budget) || Number(indexDoc.chars) > Number(indexDoc.budget)) return 'bad'
        if (Number(dream.lastFailAt) > 0 && Number(dream.lastFailAt) >= Number(dream.lastSuccessAt)) return 'bad'
        const warn =
          Number(globalDoc.chars) > Number(globalDoc.warn) ||
          Number(indexDoc.chars) > Number(indexDoc.warn) ||
          String(health.dangling || '').length > 0 ||
          Number(health.overLimitStuck) > 0 ||
          (Array.isArray(data.overLimit) && data.overLimit.length > 0) ||
          Number((data.overview || {}).needsReview) > 0 ||
          Number((data.overview || {}).unrefinedNotes) > 0
        return warn ? 'warn' : 'ok'
      }

      /**
       * Health card: tone badge, stable-layer usage and dangling/stuck counters.
       * @param {{ data: object, t: Function }} props - snapshot and translator.
       * @returns {import('react').ReactElement} card.
       */
      function HealthCard({ data, t }) {
        const tone = healthTone(data)
        const health = data.health || {}
        const globalDoc = health.global || { chars: 0, warn: 0, budget: 0 }
        const indexDoc = health.index || { chars: 0, warn: 0, budget: 0 }
        const label = tone === 'ok' ? t('healthOk') : tone === 'warn' ? t('healthWarn') : t('healthBad')
        const dangling = String(health.dangling || '')
        const upgrade = health.upgrade || {}
        return h(
          'section',
          { className: 'dshmp-card' },
          h(
            'div',
            { className: 'dshmp-cardHead' },
            h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'overview' }), t('healthTitle')),
            h(Badge, { tone }, h('span', { className: 'dshmp-dot' }), label),
          ),
          h(
            'dl',
            { className: 'dshmp-kv' },
            h('dt', null, t('healthGlobal')),
            h(
              'dd',
              { className: 'dshmp-mono' },
              `${formatCount(globalDoc.chars)} / ${formatCount(globalDoc.budget)}`,
              Number(globalDoc.chars) > Number(globalDoc.warn)
                ? h('span', { style: { marginLeft: 8 } }, h(Badge, { tone: Number(globalDoc.chars) > Number(globalDoc.budget) ? 'bad' : 'warn' }, t('healthWarn')))
                : null,
            ),
            h('dt', null, t('healthIndex')),
            h(
              'dd',
              { className: 'dshmp-mono' },
              `${formatCount(indexDoc.chars)} / ${formatCount(indexDoc.budget)}`,
              Number(indexDoc.chars) > Number(indexDoc.warn)
                ? h('span', { style: { marginLeft: 8 } }, h(Badge, { tone: Number(indexDoc.chars) > Number(indexDoc.budget) ? 'bad' : 'warn' }, t('healthWarn')))
                : null,
            ),
            h('dt', null, t('healthDangling')),
            h(
              'dd',
              null,
              dangling
                ? h('span', { title: dangling }, `${formatCount(dangling.length)} ${t('dcChars')}`)
                : h(Badge, { tone: 'ok' }, t('healthNone')),
            ),
            h('dt', null, t('healthStuck')),
            h('dd', null, Number(health.overLimitStuck) > 0 ? h(Badge, { tone: 'warn' }, formatCount(health.overLimitStuck)) : h(Badge, { tone: 'ok' }, t('healthNone'))),
            h('dt', null, t('healthUpgrade')),
            h('dd', null, h(Badge, { tone: upgrade.state === 'ok' ? 'ok' : 'idle' }, String(upgrade.state || 'unknown'))),
          ),
        )
      }

      /**
       * Dream status card: last success, next due and in-flight progress.
       * @param {{ data: object, t: Function }} props - snapshot and translator.
       * @returns {import('react').ReactElement} card.
       */
      function DreamCard({ data, t }) {
        const dream = data.dream || {}
        const progress = dream.progress || {}
        const nextDue = Number(dream.nextDueDays)
        const dueText = nextDue > 0 ? t('dreamDueIn', { days: nextDue }) : nextDue === 0 ? t('dreamOverdue') : t('dreamOverdue')
        return h(
          'section',
          { className: 'dshmp-card' },
          h(
            'div',
            { className: 'dshmp-cardHead' },
            h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'cost' }), t('dreamTitle')),
            h(Badge, { tone: dream.busy ? 'info' : 'idle' }, dream.busy ? t('dreamBusy') : t('dreamIdle')),
          ),
          h(
            'dl',
            { className: 'dshmp-kv' },
            h('dt', null, t('dreamLastSuccess')),
            h('dd', { className: 'dshmp-mono' }, dream.lastSuccessAt ? formatTime(dream.lastSuccessAt) : t('dreamNever')),
            h('dt', null, t('dreamLastIntegrate')),
            h('dd', { className: 'dshmp-mono' }, dream.lastIntegrateAt ? formatTime(dream.lastIntegrateAt) : t('dreamNever')),
            h('dt', null, t('dreamNextDue')),
            h('dd', null, dream.nextDueAt ? h(Badge, { tone: nextDue > 0 ? 'ok' : 'warn' }, `${formatTime(dream.nextDueAt)} · ${dueText}`) : '—'),
            h('dt', null, t('dreamInFlight')),
            h(
              'dd',
              null,
              `${t('dreamProgress', { status: progress.status || '—', steps: formatCount(progress.steps), minutes: formatMinutes(progress.elapsedMin) })}${progress.summary ? ` · ${previewText(progress.summary)}` : ''}`,
            ),
          ),
        )
      }

      /**
       * Overview tab.
       * @param {{ data: object, t: Function }} props - snapshot and translator.
       * @returns {import('react').ReactElement} tab body.
       */
      function OverviewTab({ data, t }) {
        const overview = data.overview || {}
        const sentencesSource = overview.sentencesSource === 'db-physical' ? t('sourceDb') : t('sourceStats')
        const checkpointHint = t('dbRead')
        return h(
          React.Fragment,
          null,
          h(
            'div',
            { className: 'dshmp-stats' },
            h(StatCard, { value: formatCount(overview.topics), label: t('ovTopics') }),
            h(StatCard, { value: formatCount(overview.sentences), label: t('ovSentences'), hint: sentencesSource }),
            h(StatCard, {
              value: formatCount(overview.checkpointTopics),
              label: t('ovCheckpointTopics'),
              hint: checkpointHint,
            }),
            h(StatCard, { value: formatCount(overview.noteTopics), label: t('ovNoteTopics') }),
            h(StatCard, { value: formatCount(overview.unrefinedNotes), label: t('ovUnrefined') }),
            h(StatCard, { value: formatCount(overview.needsReview), label: t('ovReview') }),
          ),
          h(
            'div',
            { className: 'dshmp-cols' },
            h(HealthCard, { data, t }),
            h(DreamCard, { data, t }),
          ),
        )
      }

      /** State segment colours (progress bar only; badges use the tone classes). */
      const STATE_SEGMENTS = [
        { key: 'active', labelKey: 'stateActive', color: 'var(--dsw-alias-state-success-primary)' },
        { key: 'dormant', labelKey: 'stateDormant', color: 'var(--dsw-alias-state-idle-primary)' },
        { key: 'draft', labelKey: 'stateDraft', color: 'var(--dsw-alias-state-business-primary)' },
        { key: 'archived', labelKey: 'stateArchived', color: 'var(--dsw-alias-label-caption)' },
      ]

      /**
       * State distribution bar with legend.
       * @param {{ states: object, t: Function }} props - state counts.
       * @returns {import('react').ReactElement} bar.
       */
      function StateBar({ states, t }) {
        const counts = states || {}
        const total = STATE_SEGMENTS.reduce((sum, segment) => sum + (Number(counts[segment.key]) || 0), 0)
        return h(
          'div',
          null,
          h(
            'div',
            { className: 'dshmp-bar', role: 'img', 'aria-label': t('tpByState') },
            total > 0
              ? STATE_SEGMENTS.map((segment) => {
                  const value = Number(counts[segment.key]) || 0
                  if (value <= 0) return null
                  return h('span', {
                    key: segment.key,
                    style: { width: `${(value / total) * 100}%`, background: segment.color },
                    title: `${t(segment.labelKey)}: ${formatCount(value)}`,
                  })
                })
              : null,
          ),
          h(
            'div',
            { className: 'dshmp-legend' },
            STATE_SEGMENTS.map((segment) =>
              h(
                'span',
                { className: 'dshmp-legendItem', key: segment.key },
                h('span', { className: 'dshmp-legendSwatch', style: { background: segment.color } }),
                `${t(segment.labelKey)} ${formatCount(counts[segment.key])}`,
              ),
            ),
          ),
        )
      }

      /**
       * Over-limit list with tier badges.
       * @param {{ items: Array, t: Function }} props - over-limit topics.
       * @returns {import('react').ReactElement} card.
       */
      function OverLimitCard({ items, t }) {
        const list = Array.isArray(items) ? items : []
        return h(
          'section',
          { className: 'dshmp-card' },
          h(
            'div',
            { className: 'dshmp-cardHead' },
            h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'topics' }), t('tpOverLimit')),
            h(Badge, { tone: list.length ? 'warn' : 'ok' }, formatCount(list.length)),
          ),
          h('p', { className: 'dshmp-cardHint' }, t('tpOverLimitHint')),
          list.length === 0
            ? h('div', { className: 'dshmp-empty' }, t('tpOverLimitEmpty'))
            : h(
                'ul',
                { className: 'dshmp-list' },
                list.map((item) =>
                  h(
                    'li',
                    { key: item.id, className: 'dshmp-row' },
                    h(
                      'div',
                      { className: 'dshmp-rowHead', style: { padding: '6px 10px' } },
                      h(
                        'span',
                        { className: 'dshmp-rowTopic' },
                        h(Badge, { tone: item.tier === 'index' ? 'info' : item.tier === 'detail' ? 'warn' : 'bad' }, t(`tier${item.tier === 'index' ? 'Index' : item.tier === 'detail' ? 'Detail' : 'Main'}`)),
                        item.name,
                      ),
                      h(
                        'span',
                        { className: 'dshmp-rowMeta' },
                        `${formatCount(item.chars)} / ${formatCount(item.limit)}`,
                      ),
                    ),
                  ),
                ),
              ),
        )
      }

      /**
       * Review queue (up to five, expandable excerpt).
       * @param {{ items: Array, t: Function }} props - review entries.
       * @returns {import('react').ReactElement} card.
       */
      function ReviewCard({ items, t }) {
        const list = Array.isArray(items) ? items : []
        const [openId, setOpenId] = React.useState(null)
        return h(
          'section',
          { className: 'dshmp-card' },
          h(
            'div',
            { className: 'dshmp-cardHead' },
            h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'checkpoints' }), t('tpReview')),
            h(Badge, { tone: list.length ? 'warn' : 'ok' }, formatCount(list.length)),
          ),
          list.length === 0
            ? h('div', { className: 'dshmp-empty' }, t('tpReviewEmpty'))
            : h(
                'ul',
                { className: 'dshmp-list' },
                list.slice(0, 5).map((item) =>
                  h(
                    'li',
                    { key: item.id, className: 'dshmp-row' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dshmp-rowButton',
                        'aria-expanded': openId === item.id,
                        onClick: () => setOpenId((current) => (current === item.id ? null : item.id)),
                      },
                      h(
                        'span',
                        { className: 'dshmp-rowHead' },
                        h('span', { className: 'dshmp-rowTopic' }, item.name),
                        h('span', { className: 'dshmp-rowMeta' }, t('tpDays', { days: formatCount(item.days) })),
                      ),
                      h('span', { className: 'dshmp-rowPreview' }, previewText(item.excerpt)),
                    ),
                    openId === item.id ? h('div', { className: 'dshmp-body' }, item.excerpt || t('empty')) : null,
                  ),
                ),
              ),
        )
      }

      /**
       * Topics tab.
       * @param {{ data: object, t: Function }} props - snapshot and translator.
       * @returns {import('react').ReactElement} tab body.
       */
      function TopicsTab({ data, t }) {
        const counts = data.counts || {}
        const lines = Array.isArray(data.lines) ? data.lines : []
        return h(
          React.Fragment,
          null,
          h(
            'section',
            { className: 'dshmp-card' },
            h('div', { className: 'dshmp-cardHead' }, h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'topics' }), t('tpByState'))),
            h(StateBar, { states: data.topicsByState, t }),
          ),
          h(
            'div',
            { className: 'dshmp-stats', style: { marginTop: 12 } },
            h(StatCard, { value: formatCount(counts.effective), label: t('tpEffective') }),
            h(StatCard, { value: formatCount(counts.details), label: t('tpDetails') }),
            h(StatCard, { value: formatCount(counts.unmapped), label: t('tpUnmapped') }),
            h(StatCard, { value: formatCount(counts.system), label: t('tpSystem') }),
          ),
          h(
            'section',
            { className: 'dshmp-card' },
            h('div', { className: 'dshmp-cardHead' }, h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'topics' }), t('tpLines'))),
            h('p', { className: 'dshmp-cardHint' }, t('tpLinesHint')),
            lines.length === 0
              ? h('div', { className: 'dshmp-empty' }, t('empty'))
              : h(
                  'ul',
                  { className: 'dshmp-list' },
                  lines.map((line, index) =>
                    h(
                      'li',
                      { key: `${line.name}-${index}`, className: 'dshmp-rowHead', style: { padding: '6px 10px' } },
                      h('span', { className: 'dshmp-rowTopic' }, line.name),
                      h(
                        'span',
                        { className: 'dshmp-rowMeta' },
                        `${t('tpTopicsCount', { count: formatCount(line.topics) })}${line.updatedAt ? ` · ${formatTime(line.updatedAt)}` : ''}`,
                      ),
                    ),
                  ),
                ),
          ),
          h(OverLimitCard, { items: data.overLimit, t }),
          h(ReviewCard, { items: data.reviewQueue, t }),
        )
      }

      /**
       * Dream & cost tab.
       * @param {{ data: object, t: Function }} props - snapshot and translator.
       * @returns {import('react').ReactElement} tab body.
       */
      function DreamCostTab({ data, t }) {
        const cost = data.cost || {}
        const totals = cost.totals || {}
        const daily = Array.isArray(cost.daily) ? cost.daily : []
        const byKind = Array.isArray(cost.byKind) ? cost.byKind : []
        const dream = data.dream || {}
        const progress = dream.progress || {}
        const maxDaily = daily.reduce((max, entry) => Math.max(max, Number(entry.real) || 0), 0)
        const activeKinds = byKind.filter(
          (row) =>
            Number(row.n) > 0 ||
            Number(row.tokens) > 0 ||
            Number(row.estTokens) > 0 ||
            Number(row.injectedChars) > 0 ||
            Number(row.chars) > 0,
        )
        const retryCountdown = () => {
          const lastFailAt = Number(dream.lastFailAt) || 0
          if (lastFailAt <= 0 || lastFailAt < (Number(dream.lastSuccessAt) || 0)) return t('dcRetryNone')
          const elapsed = Date.now() - lastFailAt
          const remaining = Math.max(0, 2 * 3600000 - elapsed)
          return `${formatDuration(remaining)} → ${formatTime(lastFailAt + 2 * 3600000)}`
        }
        return h(
          React.Fragment,
          null,
          h(
            'section',
            { className: 'dshmp-card' },
            h(
              'div',
              { className: 'dshmp-cardHead' },
              h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'cost' }), t('dcLastRound')),
              h(Badge, { tone: progress.status === 'done' ? 'ok' : progress.status ? 'info' : 'idle' }, String(progress.status || '—')),
            ),
            h(
              'dl',
              { className: 'dshmp-kv' },
              h('dt', null, t('dcStatus')),
              h('dd', null, String(progress.status || '—'), progress.reason ? ` · ${progress.reason}` : ''),
              h('dt', null, t('dcSteps')),
              h('dd', { className: 'dshmp-mono' }, formatCount(progress.steps)),
              h('dt', null, t('dcElapsed')),
              h('dd', { className: 'dshmp-mono' }, t('dcMinutes', { n: formatMinutes(progress.elapsedMin) })),
              h('dt', null, t('dcNextDue')),
              h('dd', null, dream.nextDueAt ? `${formatTime(dream.nextDueAt)} · ${dream.nextDueDays > 0 ? t('dreamDueIn', { days: dream.nextDueDays }) : t('dreamOverdue')}` : '—'),
              h('dt', null, t('dcRetryIn')),
              h('dd', null, retryCountdown()),
              h('dt', null, t('dcHealth')),
              h('dd', null, progress.health ? h('span', null, previewText(progress.health)) : h(Badge, { tone: 'ok' }, t('healthNone'))),
              h('dt', null, t('dcSummary')),
              h('dd', null, progress.summary ? h('span', null, previewText(progress.summary)) : t('dcNoSummary')),
            ),
          ),
          h(
            'div',
            { className: 'dshmp-cols' },
            h(
              'section',
              { className: 'dshmp-card' },
              h('div', { className: 'dshmp-cardHead' }, h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'cost' }), t('dcToday'))),
              h(
                'dl',
                { className: 'dshmp-kv' },
                h('dt', null, t('dcTokens')),
                h('dd', { className: 'dshmp-mono' }, formatTokens(totals.realTotal && totals.realTotal.totalTokens)),
                h('dt', null, t('dcToday')),
                h('dd', { className: 'dshmp-mono' }, `${formatTokens(cost.today && cost.today.realTotal)} / ${formatTokens(cost.today && cost.today.estTotal)} ${t('dcEstTokens')}`),
                h('dt', null, t('dcCumulative')),
                h('dd', { className: 'dshmp-mono' }, formatTokens(totals.cumulativeTokens)),
                h('dt', null, t('dcTurnsLabel')),
                h('dd', { className: 'dshmp-mono' }, formatCount(totals.realTotal && totals.realTotal.turns)),
              ),
              h('p', { className: 'dshmp-cardHint', style: { marginTop: 12 } }, t('dcDaily')),
              daily.length === 0
                ? h('div', { className: 'dshmp-empty' }, t('dcKindEmpty'))
                : h(
                    'div',
                    { className: 'dshmp-chart' },
                    daily.map((entry) => {
                      const value = Number(entry.real) || 0
                      const height = maxDaily > 0 ? Math.max(2, Math.round((value / maxDaily) * 100)) : 2
                      return h(
                        'div',
                        { className: 'dshmp-chartCol', key: entry.date, title: `${entry.date} · ${formatTokens(value)}` },
                        h('div', { className: 'dshmp-chartBar', style: { height: `${height}%` } }),
                        h('span', { className: 'dshmp-chartLabel' }, formatDayKey(entry.date)),
                      )
                    }),
                  ),
            ),
            h(
              'section',
              { className: 'dshmp-card' },
              h(
                'div',
                { className: 'dshmp-cardHead' },
                h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'cost' }), t('dcByKind')),
              ),
              h('p', { className: 'dshmp-cardHint' }, t('dcByKindHint')),
              activeKinds.length === 0
                ? h('div', { className: 'dshmp-empty' }, t('dcKindEmpty'))
                : activeKinds.map((row) => {
                    const parts = []
                    if (row.kind === 'checkpointWrite') {
                      parts.push(`${t('dcOk')} ${formatCount(row.ok)}`, `${t('dcFailed')} ${formatCount(row.fail)}`, `${t('dcRetryCount')} ${formatCount(row.retry)}`, `${t('dcAvgDur')} ${formatDuration(row.avgDurMs)}`)
                    } else if (row.kind === 'hostMain' || row.kind === 'hostSub' || row.kind === 'hostUsage') {
                      parts.push(`${t('dcCacheRead')} ${formatTokens(row.cacheRead)}`, `${t('dcTurns', { n: formatCount(row.turns) })}`)
                    } else if (row.injectedChars > 0) {
                      parts.push(`${t('dcInjected')} ${formatCount(row.injectedChars)}`, `${t('dcEstTokens')} ${formatTokens(row.estTokens)}`)
                    } else if (row.kind === 'memorySearch') {
                      parts.push(`${t('dcResultChars')} ${formatCount(row.resultChars)}`, `${t('dcMiss')} ${formatCount(row.miss)}`)
                    } else if (row.kind === 'archive') {
                      parts.push(`${t('dcWritten')} ${formatCount(row.written)}`)
                    } else if (row.bytes > 0) {
                      parts.push(`${t('dcBytes')} ${formatCount(row.bytes)}`)
                    } else if (row.beforeChars > 0 || row.afterChars > 0) {
                      parts.push(t('dcBeforeAfter', { before: formatCount(row.beforeChars), after: formatCount(row.afterChars) }))
                    }
                    const primary = row.tokens > 0 ? formatTokens(row.tokens) : row.estTokens > 0 ? formatTokens(row.estTokens) : row.injectedChars > 0 ? formatCount(row.injectedChars) : formatCount(row.n)
                    return h(
                      'div',
                      { className: 'dshmp-costRow', key: row.kind },
                      h(
                        'div',
                        { className: 'dshmp-costHead' },
                        h('span', { className: 'dshmp-costKind' }, row.kind),
                        h('span', { className: 'dshmp-costValue' }, `${primary} ${row.tokens > 0 ? t('dcTokens') : ''}`.trim()),
                      ),
                      h(
                        'div',
                        { className: 'dshmp-costMeta' },
                        h('span', null, `${t('dcCalls')} ${formatCount(row.n)}`),
                        parts.map((part, index) => h('span', { key: index }, part)),
                      ),
                    )
                  }),
            ),
          ),
        )
      }

      /**
       * Tools tab: copy targets, graph pointer and the recent event tail.
       * @param {{ data: object, t: Function, onRefresh: Function }} props - snapshot, translator, refresh.
       * @returns {import('react').ReactElement} tab body.
       */
      function ToolsTab({ data, t, onRefresh }) {
        const events = Array.isArray(data.events) ? data.events : []
        const url = browserPanelUrl()
        return h(
          React.Fragment,
          null,
          h(
            'section',
            { className: 'dshmp-card' },
            h('div', { className: 'dshmp-cardHead' }, h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'link' }), t('toolsBrowser'))),
            h('p', { className: 'dshmp-cardHint' }, t('toolsBrowserHint', { path: BROWSER_PANEL_PATH })),
            h('div', { className: 'dshmp-linkRow' }, h('code', { className: 'dshmp-code' }, url), h(CopyButton, { text: url, label: t('copyUrl'), t, small: true })),
          ),
          h(
            'section',
            { className: 'dshmp-card' },
            h('div', { className: 'dshmp-cardHead' }, h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'tools' }), t('toolsCommand'))),
            h('p', { className: 'dshmp-cardHint' }, t('toolsCommandHint', { command: PANEL_COMMAND })),
            h('div', { className: 'dshmp-linkRow' }, h('code', { className: 'dshmp-code' }, PANEL_COMMAND), h(CopyButton, { text: PANEL_COMMAND, label: t('copyCommand'), t, small: true })),
          ),
          h(
            'section',
            { className: 'dshmp-card' },
            h('div', { className: 'dshmp-cardHead' }, h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'topics' }), t('toolsGraph'))),
            h('p', { className: 'dshmp-cardHint' }, t('toolsGraphHint', { path: BROWSER_PANEL_PATH })),
          ),
          h(
            'section',
            { className: 'dshmp-card' },
            h(
              'div',
              { className: 'dshmp-cardHead' },
              h('h2', { className: 'dshmp-cardTitle' }, h(Icon, { name: 'checkpoints' }), t('toolsEvents')),
              h(Badge, { tone: 'idle' }, formatCount(events.length)),
            ),
            h('p', { className: 'dshmp-cardHint' }, t('toolsEventsHint')),
            events.length === 0
              ? h('div', { className: 'dshmp-empty' }, t('toolsEventsEmpty'))
              : h(
                  'ul',
                  { className: 'dshmp-events' },
                  events
                    .slice()
                    .reverse()
                    .map((event, index) =>
                      h(
                        'li',
                        { className: 'dshmp-event', key: `${event.t}-${index}` },
                        h('span', { className: 'dshmp-eventTime' }, formatTime(event.t)),
                        h(Badge, { tone: 'info' }, String(event.type || '—')),
                        h('span', { className: 'dshmp-eventDetail' }, String(event.detail || '')),
                      ),
                    ),
                ),
            h('div', { className: 'dshmp-linkRow' }, h('button', { type: 'button', className: 'dshmp-button', onClick: onRefresh }, h(Icon, { name: 'refresh' }), t('refresh'))),
            h('p', { className: 'dshmp-cardHint', style: { marginTop: 8, marginBottom: 0 } }, t('toolsRefreshHint')),
          ),
        )
      }

      /** Tab descriptors, in display order. */
      const TABS = [
        { id: 'overview', labelKey: 'tabOverview', icon: 'overview' },
        { id: 'topics', labelKey: 'tabTopics', icon: 'topics' },
        { id: 'checkpoints', labelKey: 'tabCheckpoints', icon: 'checkpoints' },
        { id: 'notes', labelKey: 'tabNotes', icon: 'notes' },
        { id: 'cost', labelKey: 'tabCost', icon: 'cost' },
        { id: 'tools', labelKey: 'tabTools', icon: 'tools' },
        // [4.5.50] 第 7 个 Tab：基础设置（原 dsh-memory 两节面板的配置内容）
        //   用户口径：「保留基础设置作为第 7 个 Tab」
        { id: 'settings', labelKey: 'tabSettings', icon: 'tools' },
      ]

      /**
       * The main-area page: read the snapshot when the panel opens and render it.
       * @param {{ t?: Function }} props - localized copy from the registration namespace.
       * @returns {import('react').ReactElement} the page.
       */
      // [4.5.52] 第 7 个 Tab「设置」的独立状态壳：直接读写 /dsh-memory/config，向 MemorySettingsRow 提供真正的函数型 useStore 与 setConfigField
      function SettingsTabWrapper() {
        const [cfg, setCfg] = React.useState({
          integrateEnabled: false,
          integrateDays: 7,
          monitorEnabled: true,
          staleSessionDays: 5,
          monitorSummary: '',
          status: 'loading',
          semanticSearch: { enabled: false, protocol: 'openai-compatible', endpoint: '', baseUrl: '', apiKeyEnv: '', model: '', extraBody: null, extraHeaders: null, sentenceLevel: false },
          reranker: { enabled: false, protocol: 'openai-compatible', endpoint: '', baseUrl: '', apiKeyEnv: '', model: '', extraBody: null, extraHeaders: null, timeoutMs: 1800 },
	          queryExpansion: { enabled: false },
	          maintenanceLlm: { enabled: false },
	          subagentModel: { provider: '', model: '', reasoningEffort: '' },
	        })
        const [loadState, setLoadState] = React.useState('loading')
        const [loadError, setLoadError] = React.useState('')
        const [loadTick, setLoadTick] = React.useState(0)
        React.useEffect(() => {
          let alive = true
          setLoadState('loading')
          setLoadError('')
          fetch('/dsh-memory/config', { cache: 'no-store' })
            .then((r) => {
              if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status ? r.status : 'error'))
              return r.json()
            })
            .then((j) => {
              if (!alive) return
              if (!j || j.ok !== true || !j.cfg) throw new Error((j && j.error) || '宿主未返回配置')
              // [host-model] 读到的才是真值；加载完成前不渲染默认草稿，避免把默认值（5 天/空路由）误当成生效值。
              setCfg((prev) => Object.assign({}, prev, j.cfg, { status: 'ready' }))
              setLoadState('ready')
            })
            .catch((e) => { if (alive) { setLoadError((e && e.message) || String(e)); setLoadState('error') } })
          return () => { alive = false }
        }, [loadTick])
        const useLocalStore = (selector) => (typeof selector === 'function' ? selector(cfg) : cfg)
        const setConfigField = (field, value) => {
          const patch = {}
          patch[field] = value
          return fetch('/dsh-memory/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
            .then((r) => r.json().then((j) => Object.assign({ httpOk: r.ok }, j)))
            .then((j) => {
              if (!j || j.ok !== true) return { ok: false, error: (j && j.error) || '宿主拒绝写入' }
              if (j.cfg) {
                setCfg((prev) => Object.assign({}, prev, j.cfg, { status: 'ready' }))
                try {
                  const acts = typeof panelInjected === 'function' ? panelInjected() : null
                  if (acts && typeof acts.sync === 'function') acts.sync(Object.assign({}, j.cfg, { status: 'ready' }), Date.now())
                } catch {}
              }
              return { ok: true }
            })
            .catch((e) => ({ ok: false, error: (e && e.message) ? e.message : String(e) }))
        }
        if (loadState === 'loading') return h('div', { style: { padding: '24px 4px', color: 'var(--dsw-alias-label-tertiary)', fontSize: '13px' } }, '正在读取记忆设置（生效值来自 ~/.dsh/memory/.config.json）…')
        if (loadState === 'error') return h('div', { style: { padding: '24px 4px', display: 'flex', flexDirection: 'column', gap: '10px', color: 'var(--dsw-alias-label-primary)', fontSize: '13px' } },
          h('div', null, '读取记忆设置失败：' + loadError + '（未显示默认草稿，避免误以为是生效值）'),
          h('button', { type: 'button', onClick: () => setLoadTick((x) => x + 1), style: { alignSelf: 'flex-start', height: '30px', padding: '0 12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-module-platform)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', fontSize: '12px' } }, '重新读取')
        )
        return h(MemorySettingsRow, { useStore: useLocalStore, setConfigField, __hideHeader: true, __hideCost: true, __cloudDefaultOpen: true })
      }

      function MemoryPanelPage(props) {
        const t = makeTranslator(props && props.t)
        const [reload, setReload] = React.useState(0)
        const [phase, setPhase] = React.useState('loading')
        const [payload, setPayload] = React.useState(null)
        const [failure, setFailure] = React.useState('')
        const [tab, setTab] = React.useState('overview')
        const [browserCopied, setBrowserCopied] = React.useState(false)

        React.useEffect(() => {
          const controller = new AbortController()
          let live = true
          setPhase('loading')
          setFailure('')
          const headers = { accept: 'application/json' }
          if (reload > 0) headers['x-dshmp-refresh'] = '1'
          fetch(ENDPOINT, { signal: controller.signal, cache: 'no-store', headers })
            .then((response) => {
              if (!response.ok) throw new Error(`HTTP ${response.status}`)
              return response.json()
            })
            .then((data) => {
              if (!live) return
              if (!data || data.ok !== true) {
                setPayload(data && typeof data === 'object' ? data : null)
                setPhase('unavailable')
                return
              }
              setPayload(data)
              setPhase('ready')
            })
            .catch((error) => {
              if (!live || controller.signal.aborted) return
              setFailure(String((error && error.message) || error))
              setPhase('error')
            })
          return () => {
            live = false
            controller.abort()
          }
        }, [reload])

        const refreshing = phase === 'loading'
        const data = payload !== null && payload.ok === true ? payload : null
        const unavailableCode = payload && typeof payload.code === 'string' ? payload.code : 'unknown'
        const unavailableText = (() => {
          const key = `unavailable${unavailableCode
            .split('-')
            .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
            .join('')}`
          const text = t(key)
          return text === key ? t('unavailableUnknown') : text
        })()
        const topicDbOff = data !== null && data.topicDbEnabled === false

        const refresh = () => setReload((value) => value + 1)

        const onOpenBrowser = () => {
          copyToClipboard(browserPanelUrl()).then((ok) => {
            if (!ok) return
            setBrowserCopied(true)
            setTimeout(() => setBrowserCopied(false), 1600)
          })
        }

        let body
        if (phase === 'loading' && payload === null) {
          body = h('div', { className: 'dshmp-state' }, t('loading'))
        } else if (phase === 'error') {
          body = h(
            'div',
            { className: 'dshmp-state', role: 'alert' },
            h('p', { className: 'dshmp-stateTitle' }, t('errorTitle')),
            h('p', { className: 'dshmp-stateText' }, failure),
            h('button', { type: 'button', className: 'dshmp-button', onClick: refresh }, t('errorRetry')),
          )
        } else if (phase === 'unavailable') {
          body = h(
            'div',
            { className: 'dshmp-state', role: 'alert' },
            h('p', { className: 'dshmp-stateText' }, unavailableText),
            h('button', { type: 'button', className: 'dshmp-button', onClick: refresh }, t('errorRetry')),
          )
        } else if (data !== null) {
          let tabBody
          if (tab === 'topics') tabBody = h(TopicsTab, { data, t })
          else if (tab === 'checkpoints')
            tabBody = h(ItemSection, {
              title: t('cpTitle'),
              hint: t('cpHint'),
              items: data.checkpoints,
              emptyText: t('cpEmpty'),
              t,
              groupByWorkspace: true,
              iconName: 'checkpoints',
            })
          else if (tab === 'notes')
            tabBody = h(ItemSection, {
              title: t('ntTitle'),
              hint: t('ntHint'),
              items: data.notes,
              emptyText: t('ntEmpty'),
              t,
              groupByWorkspace: false,
              showUnrefined: true,
              iconName: 'notes',
            })
          else if (tab === 'cost') tabBody = h(DreamCostTab, { data, t })
          else if (tab === 'tools') tabBody = h(ToolsTab, { data, t, onRefresh: refresh })
          // [4.5.52] 第 7 个 Tab：基础设置 —— 独立拉取/写回 /dsh-memory/config，不再依赖 main 槽位传 store/inject
          //   （修复两处真机缺陷：① main 槽位传 inject:()=>boundActions 在未打开设置页时返回 null 致 bindInjectSources 崩；
          //    ② 原写法把 store descriptor 传给 useStore 且把 boundActions 当 setConfigField 导致设置 Tab 无法读写）
          else if (tab === 'settings') {
            tabBody = h(
              'div',
              { className: 'dshmp-settingsWrap' },
              h(SettingsTabWrapper, null),
              h('div', { style: { marginTop: '18px' } }, h(CostPanel, null)),
            )
          }
          else tabBody = h(OverviewTab, { data, t })
          body = h(
            React.Fragment,
            null,
            topicDbOff ? h('p', { className: 'dshmp-notice' }, t('noticeTopicDbOff')) : null,
            data.dbError
              ? h('p', { className: 'dshmp-notice' }, t('noticeDbError', { code: data.dbError.code || 'unknown' }))
              : null,
            h(
              'div',
              { className: 'dshmp-tabs', role: 'tablist' },
              TABS.map((entry) =>
                h(
                  'button',
                  {
                    key: entry.id,
                    type: 'button',
                    role: 'tab',
                    className: 'dshmp-tab',
                    'aria-selected': tab === entry.id,
                    onClick: () => setTab(entry.id),
                  },
                  h(Icon, { name: entry.icon }),
                  t(entry.labelKey),
                ),
              ),
            ),
            h('div', { role: 'tabpanel' }, tabBody),
            h(
              'p',
              { className: 'dshmp-footer' },
              data.source === 'db-physical' ? t('footnoteDb') : t('footnoteStats'),
              ' ',
              t('updatedAt', { time: formatTime(data.generatedAt) }),
            ),
          )
        } else {
          body = h('div', { className: 'dshmp-state' }, t('loading'))
        }

        return h(
          'div',
          { className: 'dshmp-page' },
          h('style', { key: 'dshmp-style' }, CSS),
          h(
            'div',
            { className: 'dshmp-scroll' },
            h(
              'div',
              { className: 'dshmp-content' },
              h(
                'div',
                { className: 'dshmp-heading' },
                h(
                  'div',
                  { className: 'dshmp-headingText' },
                  h('h1', null, t('title')),
                  h('p', { className: 'dshmp-subtitle' }, t('subtitle')),
                ),
                h(
                  'div',
                  { className: 'dshmp-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dshmp-button',
                      onClick: refresh,
                      disabled: refreshing,
                      'aria-busy': refreshing,
                    },
                    h(Icon, { name: 'refresh' }),
                    refreshing ? t('refreshing') : t('refresh'),
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'dshmp-button', onClick: onOpenBrowser },
                    h(Icon, { name: 'link' }),
                    browserCopied ? t('copied') : t('openBrowser'),
                  ),
                ),
              ),
              body,
            ),
          ),
        )
      }

      /**
       * Left-sidebar launcher glyph: a note card with text lines.
       * @param {{ size?: number, active?: boolean }} props - sidebar icon share.
       * @returns {import('react').ReactElement} the icon.
       */
      function MemoryPanelIcon(props) {
        const size = Number(props && props.size) || 16
        return h(
          'svg',
          {
            width: size,
            height: size,
            viewBox: '0 0 16 16',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.25,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
            focusable: 'false',
            style: { display: 'block' },
          },
          h('rect', { x: 2.4, y: 2.4, width: 11.2, height: 11.2, rx: 2.6 }),
          h('path', { d: 'M5.1 5.9h5.8' }),
          h('path', { d: 'M5.1 8h5.8' }),
          h('path', { d: 'M5.1 10.1h3.4' }),
        )
      }


      const __panelExports = {
        inject: ['slots', 'locale'],
        apply(ctx) {
          ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'memory-panel: dictionaries')
          const t = ctx.locale.bind(NS)

          ctx.effect(
            () => () => {
              try {
                const layout = ctx.get('layout')
                const info = layout && layout.panelInfo
                const snapshot = info && typeof info.getSnapshot === 'function' ? info.getSnapshot() : undefined
                if (snapshot && snapshot.activePanelId === PANEL_ID) layout.selectPanel(null)
              } catch {
                /* leaving the panel is best effort during teardown */
              }
            },
            'memory-panel: leave the panel on unload',
          )

          ctx.slots.inject('main', () =>
            ctx.slots.register(
              {
                name: 'main',
                key: PANEL_ID,
                locale: NS,
              },
              MemoryPanelPage,
            ),
          )

          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 100,
                locale: NS,
                label: () => t('panel'),
              },
              MemoryPanelIcon,
            ),
          )
        }
      }

      /** 六分区面板的 apply（由 dsh-memory apply 在其后调用；失败仅 warn） */
      function panelClientApply(ctx) {
        try {
          if (__panelExports && typeof __panelExports.apply === "function") return __panelExports.apply(ctx);
        } catch (ePanel) {
          console.warn("[dsh-memory-client] 六分区面板注册失败（不影响设置页）:", ePanel && ePanel.message ? ePanel.message : String(ePanel));
        }
      }
    return { apply: panelClientApply };
	});
	/** 实例化六分区面板（幂等：多次调用复用同一实例） */
	let __panelInstance = null;
	function __panelGet() {
		if (!__panelInstance) __panelInstance = __panelFactory(store, () => boundActions);
		return __panelInstance;
	}

		function apply(ctx) {
			let revision = 0;

			let scope;
			try {
				// [2026-09-23] settingsScope.bind → configForms.get（dsh 升级改名）
				scope = ctx.configForms.get(NS);
			} catch (e) {
				console.warn("[dsh-memory-client] configForms.get 失败:", e && e.message ? e.message : String(e));
			}

			// [2026-10-06 修复] **快照不是本命名空间的真值来源**（这正是「设置了会自动变成默认值」的真因）：
			//   本插件自持久化在 ~/.dsh/memory/.config.json（宿主侧优先级最高），而宿主 settings 文档里只有
			//   loader/schema 层——cordis.patch.yml 里的配置默认值，加上
			//   schema 默认 `integrateEnabled: false` / `integrateDays: 7`。
			//   旧写法把快照 value 无条件写进 store（类型守卫只挡 undefined，挡不住这些**真实的默认值**），
			//   于是每次镜像刷新（设置页打开 / settings/document-updated / connection/reset）都会把用户刚设好
			//   的值盖回默认值。现在：快照只提供 status；配置字段一律以 fetchConfig() 的真值为准，并在每次
			//   快照推送后立刻重新断言（节流）。
			//   注：revision 原先是「有的调用点先自增再传、sync() 却传自增前的值」——同一刻度被两个约定混用，
			//   导致快照写入时灵时不灵。统一走 bump()：先自增再传，语义唯一。
			const bump = () => { revision += 1; return revision; };

			// [2026-09-23 选项1] 真值源头：拉 host 自持久化端点（/dsh-memory/config）刷进 store ——
			//   否则设置页只认宿主快照里那个（可能不存在的）值，用户看到的不是生效值（实测数字框渲染为空）。
			const fetchConfig = () => {
				return fetch("/dsh-memory/config", { cache: "no-store" })
					.then((r) => (r.ok ? r.json() : null))
					.then((j) => {
						if (!j || j.ok !== true || !j.cfg || !boundActions) return;
						try { boundActions.sync(Object.assign({}, j.cfg, { status: "ready" }), bump()); } catch (e) {}
					})
					.catch(() => { /* 端点不可用（宿主降级）时静默，保持当前回显 */ });
			};

			// 真值拉取节流（1.5s）：镜像刷新可能很密集，避免把端点打爆
			let lastCfgFetchAt = 0;
			const refreshConfigThrottled = () => {
				const now = Date.now();
				if (now - lastCfgFetchAt < 1500) return;
				lastCfgFetchAt = now;
				Promise.resolve(fetchConfig()).catch(() => {});
			};

			// 把 settings 快照同步进 store（store 实例的 boundActions 由 slots 框架经 inject 工厂提供）
			//   **只同步 status**：配置字段绝不从快照取值（见上，快照里是本命名空间的默认层）。
			const sync = () => {
				if (!boundActions) return;
				const snap = scope ? scope.getSnapshot() : null;
				boundActions.sync({ status: (snap && snap.status) || "ready" }, bump());
				refreshConfigThrottled();   // 快照可能刚把回显改掉 → 立刻用真值覆盖回来
			};

			if (scope) {
				scope.subscribe(sync);
			}

			// [2026-09-23 选项1] 用户配置写入：POST 到 host 端点，成功后拉回生效值刷新 store
			const patchConfig = (patch) => {
				return fetch("/dsh-memory/config", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(patch)
				}).then((r) => r.json().then((j) => Object.assign({ httpOk: r.ok }, j)))
					.then((j) => {
						if (!j || j.ok !== true) return { ok: false, error: (j && j.error) || "宿主拒绝写入" };
						if (j.cfg && boundActions) {
							try { boundActions.sync(Object.assign({}, j.cfg, { status: "ready" }), bump()); } catch (e) {}
						}
						return { ok: true };
					})
					.catch((e) => ({ ok: false, error: (e && e.message) ? e.message : String(e) }));
			};

			const injected = (actions) => {
				boundActions = actions;
				sync();
				Promise.resolve(fetchConfig()).catch(() => {});
				// [2026-09-23 修复] 原实现丢弃 scope.set() 的 Promise —— 它 resolve(false) 表示宿主拒绝，
				//   无人观察 ⇒ 写入静默失败且界面无提示。现统一返回 Promise<boolean>，由 UI 决定提示/保留草稿。
				//   注意：scope 为 undefined（configForms 不可用）时 resolve(false)，走同一条失败提示路径。
				return {
					// [2026-09-23 选项1] 写入改走 host 自持久化端点（POST /dsh-memory/config）：
					//   dsh 0.1.7 的 config-editor 写回校验走 composeEntries(55 层)，本地插件条目恒被拒
					//   （实测 docAfter 已改而 composed 为空 → 抛 overridden）。端点落盘 ~/.dsh/memory/.config.json，
					//   优先级高于 loader config；返回 ok:true/false 供 UI 反馈。
					setConfigField: (field, value) => patchConfig(JSON.parse("{\"" + field + "\":" + JSON.stringify(value) + "}"))
				};
			};

			ctx.slots.inject("settings.general.item", () => ctx.slots.register({
				name: "settings.general.item",
				id: "dsh-memory",
				order: 12,
				store: store,
				inject: injected
			}, MemorySettingsEntry));   // [4.5.47] 设置页只留跳转入口，完整配置在左侧记忆面板
			// [header-memory-indicator 2026-11-07] 会话标题栏动作区（slot scope:session，props 带 sessionId）
			//   id 必须唯一（契约 registerOptions 要求），order 小、排在 shipped actions 之后，不抢标题。
			try {
				ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
					name: "conversation.session.header.actions",
					id: "dsh-memory-status",
					order: 20,
					label: "记忆状态"
				}, HeaderMemoryIndicator));
			} catch (eHeader) {
				console.warn("[dsh-memory-client] 标题栏记忆状态注册失败（忽略，不影响设置页）:", eHeader && eHeader.message ? eHeader.message : String(eHeader));
			}

			// [memory-ops-toast 2026-11-08] shell.overlay（kind:"list"）：记忆操作 Toast 常驻浮层
			try {
				if (primitives && typeof primitives.Toast === "function") ctx.slots.inject("shell.overlay", () => ctx.slots.register({
					name: "shell.overlay",
					id: "dsh-memory-ops-toast"
				}, MemoryOpsToast));
			} catch (eToast) {
				console.warn("[dsh-memory-client] 记忆操作 Toast 注册失败（忽略，不影响设置页/标题栏）:", eToast && eToast.message ? eToast.message : String(eToast));
			}
			// 轮询 ops.json（2s；隐藏页暂停；apply 卸载时清 timer）
			try { ctx.effect(() => { startOpsPolling(); return () => { stopOpsPolling(); }; }); } catch (ePoll) { /* 静默 */ }

			// [4.5.50] 旧的两节面板不再注册 main/sidebar 槽位。
			//   用户口径：「两个插件整合进记忆插件吧」+「保留基础设置作为第 7 个 Tab」
			//   ⇒ 槽位让给六分区面板（原独立插件已原样搬入下方 IIFE），
			//     旧面板的配置内容由六分区面板的「设置」第 7 个 Tab 承载。
			//   保留 MemorySidebarPanel / MemorySettingsRow / CostPanel 组件本身（六分区里复用）。
			console.log("[dsh-memory-client] 设置行已注册；左侧面板槽位交给六分区面板（原独立插件整合）");

		// [4.5.50] 六分区面板（原独立插件整合）。放最后：失败不影响设置页注册。
		try { __panelGet().apply(ctx); } catch (eP2) { console.warn("[dsh-memory-client] 六分区面板挂载失败:", eP2 && eP2.message ? eP2.message : String(eP2)); }
		}

		// [memory-ops-toast] 自测钩子（纯内存队列，生产行为不变；仅供 test/_memory-toast-selftest.mjs）
		exports.__opsTest = {
			enqueue: opsEnqueue,
			queue: opsQueue,
			active: () => opsActive,
			done: opsDone,
			baseText: opsBaseText,
			itemText: opsItemText,
			reset: () => { opsQueue.length = 0; opsActive = null; opsLastTs = 0; },
			mergeMs: OPS_MERGE_MS,
			queueMax: OPS_QUEUE_MAX,
			holdMs: OPS_HOLD_MS,
			pollMs: OPS_POLL_MS
		};

	// [4.5.50] 六分区记忆面板（原独立插件 @dsh-local/view-f1f34574… v1.1.0 原样搬入）
	//   用户口径：「两个插件整合进记忆插件吧」「保留基础设置作为第 7 个 Tab」
	//   用 IIFE 隔离作用域：原代码有自己的 NS/PANEL_ID/React 等标识符，避免与本文件冲突。
	// [4.5.50] 延迟工厂：六分区代码在 apply() 里才实例化（此时 store/boundActions 已就绪）


	// [4.5.50] 六分区面板需要 slots / locale（原插件自带，合并进来）
	for (const dep of ["slots", "locale"]) { if (!inject.includes(dep)) inject.push(dep); }
		exports.inject = inject;
		exports.apply = apply;
		return module.exports;
	}
});
