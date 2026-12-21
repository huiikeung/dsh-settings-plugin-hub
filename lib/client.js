/**
 * dsh-settings-plugin-hub —— 浏览器半边。
 *
 * 目标：让设置弹窗的左侧导航栏清爽。做法不是去改别人的注册（slot 账本由各插件
 * 自己的 fiber 拥有，第三方既不能撤销也不能改别人的条目），而是：
 *
 *   1. 自己注册一个 `settings.section` 分页「第三方插件」（order 1000，排在最后）；
 *   2. 把所有第三方插件注册的分页从左侧栏「收纳」掉——给对应 <button> 打上标记并
 *      `display:none`，元素本身留在 DOM 里，React 重渲染后由 MutationObserver 重放；
 *   3. 收纳页里按「本地安装 / 非本地安装 / 来源未识别」把分页列成卡片；
 *   4. 点击卡片时对那个被隐藏的原生 <button> 派发 click —— 官方外壳自己完成
 *      activeId 切换与内容渲染，因此第三方分页的原生行为（生命周期、关闭、路由）
 *      一字不改，我们只是把它藏起来又替用户点了一下。
 *
 * Bundle 格式遵循 DSH client 模块系统：window.__ModuleLoader__.load({id, factory})，
 * factory 通过 require() 取得平台共享模块（这里只用到 react）。
 *
 * 失败取向：宿主端点读不到时 status=error，hiddenIds 为空 —— 一个分页都不藏，
 * 左侧栏保持原生。收纳永远不该让人找不到东西。
 */
window.__ModuleLoader__.load({
	id: "dsh-settings-plugin-hub",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		var react = require("react");
		var h = react.createElement;

		/** 收纳页自己的分页 id（与宿主 inventory.js 的 HUB_SECTION_ID 一致）。 */
		var SECTION_ID = "third-party-plugins";
		/** 左侧栏唯一保留的第三方入口标题。 */
		var HUB_TITLE = "第三方插件";
		/** 宿主端点前缀与动作头。
		 *  路径必须是「文档相对」（不带前导斜杠）：DSH 0.1.7 起浏览器路由一律按
		 *  文档基址解析（官方 combo 就是 plugins/??... 这种相对引用），应用可以被
		 *  fnOS 网关等反代挂在任意前缀下（/app/deepseek-harness/...）。带前导斜杠
		 *  的绝对路径在带前缀的部署里会打到反代根上、拿回 HTML 壳，fetch 解析
		 *  JSON 就炸（"Unexpected token '<'"）。相对路径两种部署通吃。 */
		var API_BASE = "settings-plugin-hub";
		var ACTION_HEADER = "x-settings-plugin-hub-action";
		/** DOM 标记：原生分页按钮 → 分页 id / 是否已被收纳。 */
		var ATTR_SECTION = "data-dsh-hub-section";
		var ATTR_HIDDEN = "data-dsh-hub-hidden";
		/** 设置弹窗根节点（官方外壳的固定形状）。 */
		var DIALOG_SELECTOR = '[role="dialog"][aria-modal="true"]';
		/** 账本变化后重新解析的防抖时长。 */
		var RESOLVE_DEBOUNCE_MS = 150;
		/** 弹窗存在时的兜底重放间隔（React 重渲染之外的意外丢失）。 */
		var RAIL_SWEEP_MS = 2000;
		/** 卡片标题：三个分组。 */
		var GROUP_TITLES = {
			local: "本地安装",
			remote: "非本地安装",
			unknown: "来源未识别",
		};

		//#region 外部 store（左侧栏 watch 与收纳页共享同一份快照）
		var state = {
			status: "loading", // loading | ready | error
			error: "",
			groups: { local: [], remote: [], unknown: [] },
			hiddenIds: [],
			sections: [],
			resolvedAt: 0,
			showAll: false,
			resolveError: "",
			// 「固定在左侧栏显示」白名单（宿主持久化在 plugin-data/…/pins.json）：
			// hiddenIds 减去 pins 才是真正收走的分页。
			pins: [],
			pinsUpdatedAt: 0,
			pinsBusy: false,
			pinsNotice: "",
			pinsError: "",
			// 主侧栏「取消固定」记忆（浏览器本地持久化，跨重启）。
			memEnabled: true,
			memUnpinned: [],
			memStatus: "loading", // loading | ready | unsupported
			memError: "",
			memNotice: "",
		};
		var listeners = new Set();

		function getState() {
			return state;
		}

		function setState(patch) {
			var next = {};
			for (var key in state) next[key] = state[key];
			for (var patchKey in patch) next[patchKey] = patch[patchKey];
			state = next;
			listeners.forEach(function (fn) {
				try {
					fn();
				} catch (error) {
					console.error("[settings-plugin-hub] listener failed:", error);
				}
			});
		}

		function subscribe(fn) {
			listeners.add(fn);
			return function () {
				listeners.delete(fn);
			};
		}
		//#endregion

		//#region 纯逻辑（可单测：不碰 DOM，只吃普通对象）
		/** 解析 slot 的 label（字符串或跟随语言的 thunk）。 */
		function labelOf(label) {
			if (typeof label === "function") {
				try {
					var value = label();
					return value === null || value === undefined ? "" : String(value);
				} catch (error) {
					return "";
				}
			}
			return typeof label === "string" ? label : "";
		}

		/**
		 * 读 slot 条目的 registrant（客户端 Loader 的 fiber 名）。
		 * DSH 0.1.7 起挂在条目顶层（slots register 把 options.registrant 摘到
		 * entry 上）；0.1.6 及更早挂在 options 里。两处都读，新旧 runtime 通吃。
		 */
		function registrantOf(entry, options) {
			if (entry && typeof entry.registrant === "string" && entry.registrant !== "") {
				return entry.registrant;
			}
			return typeof options.registrant === "string" ? options.registrant : "";
		}

		/**
		 * 把 settings.section 的账本条目投影成左侧栏行清单。
		 *
		 * 必须与官方外壳逐行对齐：外壳是 `entries().map(...).sort((a,b)=>a.order-b.order)`，
		 * 不做任何过滤（缺 id 的条目也会产生一行，id 为空串）。这里保持同一规则，
		 * 否则索引对齐会整体错位。
		 */
		function rowsFromEntries(entries) {
			var list = Array.isArray(entries) ? entries : [];
			var rows = [];
			for (var i = 0; i < list.length; i++) {
				var entry = list[i];
				var options = (entry && entry.options) || {};
				rows.push({
					id: typeof options.id === "string" ? options.id : "",
					label: labelOf(options.label),
					order: typeof options.order === "number" ? options.order : 0,
					registrant: registrantOf(entry, options),
				});
			}
			rows.sort(function (a, b) {
				return a.order - b.order;
			});
			return rows;
		}

		/** 归一化宿主返回的分组（防御脏数据：任何非数组/非对象都退化成空）。 */
		function normalizeGroups(raw) {
			var out = { local: [], remote: [], unknown: [] };
			Object.keys(out).forEach(function (key) {
				var list = raw && Array.isArray(raw[key]) ? raw[key] : [];
				out[key] = list
					.filter(function (item) {
						return item !== null && typeof item === "object" && typeof item.id === "string" && item.id.length > 0;
					})
					.map(function (item) {
						return {
							id: item.id,
							label: typeof item.label === "string" && item.label.length > 0 ? item.label : item.id,
							order: typeof item.order === "number" ? item.order : 0,
							package: typeof item.package === "string" ? item.package : "",
							spec: typeof item.spec === "string" ? item.spec : "",
							bundle: item.bundle === true,
							disabled: item.disabled === true,
							reason: typeof item.reason === "string" ? item.reason : "",
						};
					});
			});
			return out;
		}

		/** 分组里的全部分页 id —— 也就是要从左侧栏收纳掉的那些（不含固定项）。 */
		function allGroupIds(groups) {
			var ids = [];
			["local", "remote", "unknown"].forEach(function (key) {
				var list = groups && Array.isArray(groups[key]) ? groups[key] : [];
				list.forEach(function (item) {
					if (item && typeof item.id === "string" && item.id.length > 0 && ids.indexOf(item.id) < 0) ids.push(item.id);
				});
			});
			return ids;
		}

		/** 收敛来自宿主的固定项：字符串、去空白、去重（宿主也做同样的事，这边是第二道）。 */
		function normalizePinList(input) {
			if (!Array.isArray(input)) return [];
			var out = [];
			for (var i = 0; i < input.length; i++) {
				if (typeof input[i] !== "string") continue;
				var id = input[i].trim();
				if (id === "" || out.indexOf(id) >= 0) continue;
				out.push(id);
			}
			return out;
		}

		/**
		 * 真正要从左侧栏收走的分页 = 收纳全集 − 固定项。
		 *
		 * 这条规则只在这里实现一次：固定/取消固定要立刻反映到左侧栏，不能等宿主往返，
		 * 所以界面用的是本地乐观值，宿主的 pins 只是同一份事实的持久化副本。
		 */
		function effectiveHiddenIds(hiddenIds, pins) {
			var pinned = {};
			normalizePinList(pins).forEach(function (id) {
				pinned[id] = true;
			});
			return normalizePinList(hiddenIds).filter(function (id) {
				return pinned[id] !== true;
			});
		}

		/** 当前分组里真实存在的固定项（卸载插件后残留的 id 不显示）。 */
		function pinnedItems(groups, pins) {
			var byId = {};
			["local", "remote", "unknown"].forEach(function (key) {
				var list = groups && Array.isArray(groups[key]) ? groups[key] : [];
				list.forEach(function (item) {
					if (item && typeof item.id === "string") byId[item.id] = item;
				});
			});
			var out = [];
			normalizePinList(pins).forEach(function (id) {
				if (byId[id] !== undefined) out.push(byId[id]);
			});
			return out;
		}

		/** 某个分页是否已固定。 */
		function isPinned(pins, id) {
			return normalizePinList(pins).indexOf(id) >= 0;
		}

		/**
		 * 计算「第 i 个 DOM 按钮 ↔ 第 i 行账本条目」的对应关系与收纳动作。
		 *
		 * 先按索引对齐（账本与外壳用同一次排序，正常情况下严格一一对应），
		 * 索引位的 label 与账本 label 不一致时退化为按 label 找唯一匹配。
		 * 对不上的行一律不动 DOM —— 宁可少藏一个，也不要藏错一个。
		 *
		 * @returns {Array<{index:number,id:string,hide:boolean}>}
		 */
		function planRail(rows, buttons, hiddenIds, showAll) {
			var rowList = Array.isArray(rows) ? rows : [];
			var buttonList = Array.isArray(buttons) ? buttons : [];
			var hidden = {};
			if (showAll !== true) {
				(Array.isArray(hiddenIds) ? hiddenIds : []).forEach(function (id) {
					hidden[id] = true;
				});
			}
			var used = {};
			var plan = [];
			for (var i = 0; i < rowList.length; i++) {
				var row = rowList[i];
				var index = -1;
				var aligned = i < buttonList.length ? buttonList[i] : undefined;
				if (aligned !== undefined && used[i] !== true) {
					var alignedLabel = typeof aligned.label === "string" ? aligned.label : "";
					if (row.label === "" || alignedLabel === "" || alignedLabel === row.label) index = i;
				}
				if (index < 0 && row.label !== "") {
					for (var j = 0; j < buttonList.length; j++) {
						if (used[j] === true) continue;
						if (buttonList[j] && buttonList[j].label === row.label) {
							index = j;
							break;
						}
					}
				}
				if (index < 0) continue;
				used[index] = true;
				plan.push({ index: index, id: row.id, hide: row.id !== "" && hidden[row.id] === true });
			}
			return plan;
		}
		//#endregion

		//#region DOM：弹窗 / 左侧栏按钮
		/** 当前打开着的设置弹窗，未打开时为 null。 */
		function settingsDialog() {
			if (typeof document === "undefined") return null;
			try {
				return document.querySelector(DIALOG_SELECTOR);
			} catch (error) {
				return null;
			}
		}

		/** 弹窗左侧导航里的分页按钮（官方外壳里 nav 内只有这些 button）。 */
		function navButtons() {
			var dialog = settingsDialog();
			if (dialog === null) return [];
			var nav = dialog.querySelector("nav");
			if (nav === null) return [];
			var found = nav.querySelectorAll("button");
			var nodes = [];
			for (var i = 0; i < found.length; i++) nodes.push(found[i]);
			return nodes;
		}

		/** 读按钮上的分页名。
		 *  0.1.x：按钮子节点是 [svg 图标, span.navLabel]，第一个直接子 span 就是标签。
		 *  0.2.x：图标改成了 span 壳包 svg（span.navIcon > svg），第一个直接子 span
		 *  变成无文本的图标壳 —— 所以改为取「最后一个非空文本的直接子 span」，
		 *  都取不到时退回整格 textContent（svg 不贡献文本，它就是标签）。 */
		function buttonLabel(node) {
			if (node === null || node === undefined) return "";
			var spans = [];
			try {
				var found = node.querySelectorAll(":scope > span");
				for (var i = 0; i < found.length; i++) spans.push(found[i]);
			} catch (error) {
				spans = [];
			}
			for (var j = spans.length - 1; j >= 0; j--) {
				var text = (spans[j].textContent || "").trim();
				if (text !== "") return text;
			}
			return (node.textContent || "").trim();
		}

		/**
		 * 把当前快照投影到左侧栏：给按钮打上分页 id 标记，并按「收纳全集 − 固定项」隐藏。
		 * 每轮先清掉上一轮的标记再重放，保证是幂等的（不会留下半隐藏状态）。
		 */
		function applyRail() {
			var nodes = navButtons();
			if (nodes.length === 0) return 0;
			var snapshot = getState();
			var buttons = nodes.map(function (node) {
				return { label: buttonLabel(node) };
			});
			// 先确认这确实是设置弹窗的左侧栏，再动 DOM（别的 dialog 一律不碰）。
			if (!isSettingsRail(buttons)) return 0;
			for (var i = 0; i < nodes.length; i++) {
				var node = nodes[i];
				if (node.getAttribute(ATTR_HIDDEN) !== null) {
					node.style.display = "";
					node.removeAttribute(ATTR_HIDDEN);
				}
				node.removeAttribute(ATTR_SECTION);
			}
			var hidden = effectiveHiddenIds(snapshot.hiddenIds, snapshot.pins);
			var plan = planRail(snapshot.sections, buttons, hidden, snapshot.showAll);
			for (var k = 0; k < plan.length; k++) {
				var step = plan[k];
				var target = nodes[step.index];
				if (target === undefined) continue;
				target.setAttribute(ATTR_SECTION, step.id);
				if (step.hide) {
					target.style.display = "none";
					target.setAttribute(ATTR_HIDDEN, "1");
				}
			}
			return plan.length;
		}

		/** 分页 id 只允许安全字符，避免拼出畸形选择器。 */
		function safeId(id) {
			return typeof id === "string" && /^[A-Za-z0-9_.:-]+$/.test(id) ? id : null;
		}

		/**
		 * 这个 nav 是不是设置弹窗的左侧栏？
		 *
		 * 页面上可能同时存在别的 `[role=dialog][aria-modal=true]`。判据取一条最强的：
		 * 里面必须有本插件自己那一行（标题是写死的字面量，不受语言影响）。
		 * 不是设置左侧栏就整轮不动 DOM —— 少藏一次没有任何损失。
		 */
		function isSettingsRail(buttons) {
			for (var i = 0; i < buttons.length; i++) {
				if (buttons[i] !== null && buttons[i] !== undefined && buttons[i].label === HUB_TITLE) return true;
			}
			return false;
		}

		/**
		 * 替用户点名那个被收纳的原生分页按钮 —— 官方外壳随后照常渲染它的页面。
		 * @returns {boolean} 是否成功点到。
		 */
		function openSection(id) {
			var key = safeId(id);
			if (key === null) return false;
			var dialog = settingsDialog();
			if (dialog === null) return false;
			var selector = "button[" + ATTR_SECTION + '="' + key + '"]';
			var node = dialog.querySelector(selector);
			if (node === null) {
				applyRail();
				node = dialog.querySelector(selector);
			}
			if (node === null) return false;
			node.click();
			return true;
		}
		//#endregion

		//#region 主侧栏「取消固定」记忆（浏览器本地持久化，跨重启）
		/**
		 * 为什么需要它：官方侧栏把「哪些面板被取消固定」放在内存里的 snapshot store，
		 * 插件重载 / 重启 DSH 就归零（侧栏 README：Choices reset when the plugin reloads）。
		 * 这里把同一份事实镜像到 localStorage，启动时回放，于是取消固定跨重启保持。
		 *
		 * 只用浏览器本地存储、不加重启才生效的宿主端点：这份偏好本来就是「这个浏览器里的
		 * 这个窗口」的，重启后能恢复就够了，代价是换浏览器不同步。
		 */
		var MEM_KEY_ENABLED = "dsh-settings-plugin-hub:sidebar-memory-enabled";
		var MEM_KEY_UNPINNED = "dsh-settings-plugin-hub:sidebar-unpinned";
		var MEM_SAVE_DEBOUNCE_MS = 300;
		/** 主侧栏注入面（setPinned + hooks.entryPins），未连上时为 null。 */
		var sidebarFace = null;
		var sidebarPinsOff = null;
		/** 回放保存值期间为 true：此时 pin 变化是我们自己造成的，不能再写回存储。 */
		var memApplying = false;
		var memSaveTimer = null;

		function memStorage() {
			try {
				return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
			} catch (error) {
				return null;
			}
		}

		function memRead(key) {
			var store = memStorage();
			if (store === null) return null;
			try {
				return store.getItem(key);
			} catch (error) {
				return null;
			}
		}

		function memWrite(key, value) {
			var store = memStorage();
			if (store === null) return false;
			try {
				store.setItem(key, value);
				return true;
			} catch (error) {
				return false;
			}
		}

		/** 收敛保存的 unpinned 列表：复用固定项的收敛规则，再丢掉侧栏写死常显的 plugins。 */
		function normalizeUnpinned(input) {
			var out = [];
			normalizePinList(input).forEach(function (id) {
				if (id === "plugins") return;
				out.push(id);
			});
			return out;
		}

		/** 开关默认值：开（用户要的就是「取消固定后重启不再出现」）。 */
		function memReadEnabled() {
			var raw = memRead(MEM_KEY_ENABLED);
			return raw === null ? true : raw === "1";
		}

		function memReadUnpinned() {
			var raw = memRead(MEM_KEY_UNPINNED);
			if (raw === null || raw === "") return [];
			try {
				return normalizeUnpinned(JSON.parse(raw));
			} catch (error) {
				return [];
			}
		}

		function memWriteEnabled(on) {
			return memWrite(MEM_KEY_ENABLED, on ? "1" : "0");
		}

		function memWriteUnpinned(ids) {
			return memWrite(MEM_KEY_UNPINNED, JSON.stringify(normalizeUnpinned(ids)));
		}

		/**
		 * 从 'sidebar' slot 的注入面里取 setPinned 与 hooks.entryPins。
		 * inject 挂在 entry 上（DSH 0.1.7 起），options 里也有旧位置，两处都读。
		 */
		function readSidebarFace(scope) {
			var entries = [];
			try {
				if (typeof scope.slots.entriesOfSlot === "function") entries = scope.slots.entriesOfSlot("sidebar") || [];
				else if (typeof scope.slots.entries === "function") entries = scope.slots.entries("sidebar") || [];
			} catch (error) {
				entries = [];
			}
			for (var i = 0; i < entries.length; i++) {
				var entry = entries[i];
				var factory = entry && typeof entry.inject === "function"
					? entry.inject
					: (entry && entry.options && typeof entry.options.inject === "function" ? entry.options.inject : null);
				if (factory === null) continue;
				var face = null;
				try {
					face = factory();
				} catch (error) {
					face = null;
				}
				if (face === null || typeof face !== "object" || typeof face.setPinned !== "function") continue;
				var hooks = face.hooks && typeof face.hooks === "object" ? face.hooks : null;
				var pins = hooks && hooks.entryPins && typeof hooks.entryPins.getSnapshot === "function" ? hooks.entryPins : null;
				return { setPinned: face.setPinned, pins: pins };
			}
			return null;
		}

		/** 当前主侧栏真实处于「取消固定」的面板 id（拿不到时返回 null）。 */
		function currentUnpinned() {
			if (sidebarFace === null || sidebarFace.pins === null) return null;
			try {
				var snapshot = sidebarFace.pins.getSnapshot();
				return Array.isArray(snapshot) ? normalizeUnpinned(snapshot) : null;
			} catch (error) {
				return null;
			}
		}

		/** 把保存的取消固定选择回放到主侧栏；返回成功设置的条数。 */
		function memApplySaved() {
			if (sidebarFace === null || getState().memEnabled !== true) return 0;
			var saved = memReadUnpinned();
			if (saved.length === 0) return 0;
			var applied = 0;
			memApplying = true;
			try {
				for (var i = 0; i < saved.length; i++) {
					try {
						sidebarFace.setPinned(saved[i], false);
						applied += 1;
					} catch (error) {
						/* 单个 id 失败（面板已卸载等）不阻断其余 */
					}
				}
			} finally {
				memApplying = false;
			}
			return applied;
		}

		/** 防抖把当前取消固定列表写回本地存储（只在开关打开时写）。 */
		function memScheduleSave() {
			if (memSaveTimer !== null) clearTimeout(memSaveTimer);
			memSaveTimer = setTimeout(function () {
				memSaveTimer = null;
				if (memApplying || getState().memEnabled !== true) return;
				var ids = currentUnpinned();
				if (ids === null) return;
				memWriteUnpinned(ids);
				setState({ memUnpinned: ids, memStatus: "ready", memError: "" });
			}, MEM_SAVE_DEBOUNCE_MS);
		}

		/**
		 * 连上主侧栏并接管它的 pin 变化；连不上返回 false。
		 * @returns {boolean} 是否已经连上（已连上时重复调用直接返回 true）
		 */
		function memAttach(scope) {
			if (sidebarFace !== null) return true;
			var face = readSidebarFace(scope);
			if (face === null) return false;
			sidebarFace = face;
			if (face.pins !== null && typeof face.pins.subscribe === "function") {
				try {
					sidebarPinsOff = face.pins.subscribe(function () {
						if (memApplying) return;
						var ids = currentUnpinned();
						if (ids !== null) setState({ memUnpinned: ids });
						memScheduleSave();
					});
				} catch (error) {
					sidebarPinsOff = null;
				}
			}
			var applied = memApplySaved();
			var ids = currentUnpinned();
			setState({
				memStatus: "ready",
				memError: "",
				memUnpinned: ids === null ? [] : ids,
				memNotice: applied > 0 ? "已恢复上次取消固定的 " + applied + " 个面板。" : "",
			});
			return true;
		}

		function memDetach() {
			if (typeof sidebarPinsOff === "function") {
				try {
					sidebarPinsOff();
				} catch (error) {
					/* 取消订阅失败不影响卸载 */
				}
			}
			sidebarPinsOff = null;
			sidebarFace = null;
			if (memSaveTimer !== null) {
				clearTimeout(memSaveTimer);
				memSaveTimer = null;
			}
		}

		/** 开关：开 = 从现在起记住取消固定；关 = 回到原生行为并清空已记住的列表。 */
		function memSetEnabled(on) {
			var next = on === true;
			memWriteEnabled(next);
			if (next) {
				var ids = currentUnpinned();
				if (ids !== null) memWriteUnpinned(ids);
				setState({
					memEnabled: true,
					memUnpinned: ids === null ? [] : ids,
					memNotice: "已开启：此后在主侧栏取消固定的面板，重启 DSH 后保持收起。",
					memError: "",
				});
				return;
			}
			memWriteUnpinned([]);
			setState({
				memEnabled: false,
				memUnpinned: [],
				memNotice: "已关闭：取消固定只在本次运行内生效，重启后恢复显示（原生行为）。",
				memError: "",
			});
		}
		//#endregion

		//#region 与宿主对话
		/** 上报账本，换取「哪些分页被收纳、分别来自哪里」。 */
		function resolveNow(scope) {
			var entries = [];
			try {
				entries = scope.slots.entries("settings.section") || [];
			} catch (error) {
				entries = [];
			}
			var rows = rowsFromEntries(entries);
			setState({ sections: rows });
			if (rows.length === 0) {
				// 账本还没声明/已清空：不藏任何东西，等下一次账本变化再解析。
				setState({ status: "loading", error: "", hiddenIds: [], groups: { local: [], remote: [], unknown: [] } });
				applyRail();
				return;
			}
			var payload = JSON.stringify({ sections: rows });
			var options = {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: payload,
			};
			options.headers[ACTION_HEADER] = "resolve";
			fetch(API_BASE + "/resolve", options)
				.then(function (response) {
					return response.json().then(function (body) {
						return { status: response.status, body: body };
					});
				})
				.then(function (result) {
					var body = result.body;
					if (body === null || typeof body !== "object" || body.ok !== true) {
						var reason = body && typeof body.error === "string" && body.error.length > 0 ? body.error : "HTTP " + result.status;
						throw new Error(reason);
					}
					var groups = normalizeGroups(body.groups);
					var hidden = Array.isArray(body.hiddenIds) && body.hiddenIds.length > 0 ? body.hiddenIds.slice() : allGroupIds(groups);
					setState({
						status: "ready",
						error: "",
						groups: groups,
						hiddenIds: hidden,
						pins: normalizePinList(body.pins),
						pinsUpdatedAt: typeof body.pinsUpdatedAt === "number" ? body.pinsUpdatedAt : 0,
						pinsError: typeof body.pinsError === "string" ? body.pinsError : "",
						resolvedAt: Date.now(),
					});
					applyRail();
				})
				.catch(function (error) {
					// 读不到来源就一个都不藏：左侧栏保持原生，收纳页里如实说明。
					setState({
						status: "error",
						error: error && error.message ? String(error.message) : String(error),
						groups: { local: [], remote: [], unknown: [] },
						hiddenIds: [],
						resolvedAt: Date.now(),
					});
					applyRail();
				});
		}

		/** 把固定项写回宿主（唯一的写操作）。 */
		function putPins(pins) {
			var options = {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ pins: pins }),
			};
			options.headers[ACTION_HEADER] = "pins";
			return fetch(API_BASE + "/pins", options)
				.then(function (response) {
					return response.json().then(function (body) {
						return { status: response.status, body: body };
					});
				})
				.then(function (result) {
					var body = result.body;
					if (body === null || typeof body !== "object" || body.ok !== true) {
						var reason = body && typeof body.error === "string" && body.error.length > 0 ? body.error : "HTTP " + result.status;
						throw new Error(reason);
					}
					return body;
				});
		}

		/**
		 * 固定 / 取消固定一个分页。
		 *
		 * 乐观更新：先本地翻转并立刻重放左侧栏，再落盘；落盘失败就整体回退到上一次
		 * 成功的固定集合，并把原因写在收纳页上 —— 屏幕上的左侧栏永远不该出现
		 * 「看起来固定了、刷新后又回来」的假象。
		 * 写入期间按钮禁用（pinsBusy），避免两次相邻点击互相覆盖。
		 */
		function togglePinned(id) {
			var snapshot = getState();
			if (snapshot.status !== "ready" || snapshot.pinsBusy === true) return;
			if (typeof id !== "string" || id.trim() === "") return;
			var previous = normalizePinList(snapshot.pins);
			var next = previous.indexOf(id) >= 0
				? previous.filter(function (entry) {
					return entry !== id;
				})
				: previous.concat([id]);
			setState({ pins: next, pinsBusy: true, pinsNotice: "", pinsError: "" });
			applyRail();
			putPins(next)
				.then(function (body) {
					setState({
						pins: normalizePinList(body.pins),
						pinsBusy: false,
						pinsUpdatedAt: typeof body.updatedAt === "number" ? body.updatedAt : 0,
						pinsNotice: typeof body.dropped === "number" && body.dropped > 0 ? "宿主忽略了 " + body.dropped + " 条无效项" : "",
					});
					applyRail();
				})
				.catch(function (error) {
					setState({
						pins: previous,
						pinsBusy: false,
						pinsError: "固定设置没能保存：" + (error && error.message ? String(error.message) : String(error)),
					});
					applyRail();
				});
		}

		var resolveTimer = null;
		function scheduleResolve(scope, delay) {
			if (resolveTimer !== null) clearTimeout(resolveTimer);
			resolveTimer = setTimeout(function () {
				resolveTimer = null;
				resolveNow(scope);
			}, typeof delay === "number" ? delay : RESOLVE_DEBOUNCE_MS);
		}
		//#endregion

		//#region 左侧栏观察器（与收纳页是否激活无关）
		/**
		 * 设置弹窗随时可能被打开/关闭、React 也可能重建导航按钮，所以收纳动作
		 * 挂在文档级观察器上，而不是挂在收纳页组件里（组件只在收纳页激活时存在）。
		 */
		function installRailWatcher() {
			if (typeof document === "undefined" || typeof window === "undefined") return function () {};
			var scheduled = null;
			var sweep = null;
			var schedule = function () {
				if (scheduled !== null) return;
				scheduled = window.setTimeout(function () {
					scheduled = null;
					applyRail();
				}, 0);
			};
			schedule();
			var observer = null;
			if (typeof window.MutationObserver === "function") {
				observer = new window.MutationObserver(function () {
					schedule();
				});
				observer.observe(document.body, { childList: true, subtree: true });
			}
			sweep = window.setInterval(function () {
				if (settingsDialog() !== null) applyRail();
			}, RAIL_SWEEP_MS);
			return function () {
				if (scheduled !== null) window.clearTimeout(scheduled);
				if (sweep !== null) window.clearInterval(sweep);
				if (observer !== null) observer.disconnect();
				// 卸载即还原：把左侧栏交还给原生形状。
				var nodes = navButtons();
				for (var i = 0; i < nodes.length; i++) {
					if (nodes[i].getAttribute(ATTR_HIDDEN) !== null) {
						nodes[i].style.display = "";
						nodes[i].removeAttribute(ATTR_HIDDEN);
					}
					nodes[i].removeAttribute(ATTR_SECTION);
				}
			};
		}
		//#endregion

		//#region 样式
		var CSS = [
			".hub-root{display:flex;flex-direction:column;gap:16px;padding:2px 2px 24px;color:inherit}",
			".hub-title{margin:0;font-size:16px;font-weight:600;line-height:24px}",
			".hub-desc{margin:6px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,1))}",
			".hub-toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center}",
			".hub-btn{font:inherit;font-size:12px;line-height:18px;padding:4px 10px;border-radius:8px;cursor:pointer;border:1px solid rgba(127,127,127,.32);background:transparent;color:inherit}",
			".hub-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".hub-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,1))}",
			".hub-error{margin:0;font-size:12px;line-height:18px;color:#d4380d}",
			".hub-group{display:flex;flex-direction:column;gap:8px}",
			".hub-group-title{margin:0;font-size:12px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,1))}",
			".hub-list{list-style:none;margin:0;padding:0;display:grid;gap:8px;grid-template-columns:repeat(auto-fill,minmax(260px,1fr))}",
			".hub-item{display:flex;align-items:center;gap:4px;padding:6px 8px 6px 4px;border-radius:12px;border:1px solid rgba(127,127,127,.24);background:transparent;color:inherit}",
			".hub-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".hub-item.is-pinned{border-color:rgba(22,119,255,.45)}",
			".hub-item-open{flex:1;min-width:0;display:flex;align-items:center;gap:10px;text-align:left;font:inherit;cursor:pointer;padding:4px 6px;border:none;border-radius:8px;background:transparent;color:inherit}",
			".hub-item-pin{flex:none;font:inherit;font-size:11px;line-height:16px;padding:2px 8px;border-radius:999px;cursor:pointer;border:1px solid rgba(127,127,127,.32);background:transparent;color:var(--dsw-alias-label-secondary,rgba(127,127,127,1))}",
			".hub-item-pin:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".hub-item-pin.is-on{border-color:rgba(22,119,255,.5);background:rgba(22,119,255,.14);color:#1677ff}",
			".hub-item-pin:disabled{opacity:.5;cursor:default}",
			".hub-item-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}",
			".hub-item-name{font-size:13px;font-weight:500;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".hub-item-pkg{font-size:11px;line-height:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,rgba(127,127,127,1))}",
			".hub-badge{flex:none;font-size:11px;line-height:16px;padding:1px 8px;border-radius:999px;border:1px solid transparent}",
			".hub-badge-local{background:rgba(82,196,26,.16);color:#389e0d;border-color:rgba(82,196,26,.32)}",
			".hub-badge-remote{background:rgba(22,119,255,.14);color:#1677ff;border-color:rgba(22,119,255,.3)}",
			".hub-badge-unknown{background:rgba(250,173,20,.16);color:#d48806;border-color:rgba(250,173,20,.34)}",
			".hub-item-arrow{flex:none;font-size:14px;line-height:16px;opacity:.45}",
			".hub-pinned{gap:6px}",
			".hub-chips{display:flex;flex-wrap:wrap;gap:6px}",
			".hub-chip{display:inline-flex;align-items:center;gap:2px;padding:2px 4px 2px 10px;border-radius:999px;border:1px solid rgba(22,119,255,.4);background:rgba(22,119,255,.12);font-size:12px;line-height:20px}",
			".hub-chip-remove{border:none;border-radius:999px;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:13px;line-height:1;padding:0 5px}",
			".hub-chip-remove:hover{background:rgba(127,127,127,.2)}",
			".hub-chip-remove:disabled{opacity:.5;cursor:default}",
		].join("");

		function installStyles() {
			if (typeof document === "undefined") return;
			if (document.querySelector('style[data-plugin="dsh-settings-plugin-hub"]') !== null) return;
			var tag = document.createElement("style");
			tag.dataset.plugin = "dsh-settings-plugin-hub";
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}
		//#endregion

		//#region 收纳页组件
		/** 订阅外部 store 的极简 hook（不依赖 useSyncExternalStore 的版本差异）。 */
		function useHubState() {
			var pair = react.useState(getState());
			var setSnapshot = pair[1];
			react.useEffect(function () {
				setSnapshot(getState());
				return subscribe(function () {
					setSnapshot(getState());
				});
			}, []);
			return pair[0];
		}

		/** 一张分页卡片：主体点击→点亮被收纳的原生分页按钮；右侧按钮→固定/取消固定。 */
		function HubItem(props) {
			var item = props.item;
			var pinned = props.pinned === true;
			var onClick = function () {
				var opened = openSection(item.id);
				if (!opened) {
					setState({ resolveError: "暂时没找到这个分页的原生按钮，请点「重新识别」后重试，或先「临时显示全部分页」。" });
					return;
				}
				setState({ resolveError: "" });
			};
			var badgeClass = "hub-badge hub-badge-" + (props.group === "local" ? "local" : props.group === "remote" ? "remote" : "unknown");
			var subtitle = item.package !== "" ? item.package + (item.spec !== "" ? " · " + item.spec : "") : "未匹配到 profile 里已安装的包";
			return h(
				"li",
				{ key: item.id, className: "hub-item" + (pinned ? " is-pinned" : "") },
				h(
					"button",
					{ type: "button", className: "hub-item-open", onClick: onClick, title: subtitle },
					h(
						"span",
						{ className: "hub-item-main" },
						h("span", { className: "hub-item-name" }, item.label),
						h("span", { className: "hub-item-pkg" }, subtitle),
					),
					h("span", { className: badgeClass }, props.badge),
					h("span", { className: "hub-item-arrow" }, "›"),
				),
				h(
					"button",
					{
						type: "button",
						className: "hub-item-pin" + (pinned ? " is-on" : ""),
						onClick: function () {
							togglePinned(item.id);
						},
						"aria-pressed": pinned ? "true" : "false",
						disabled: props.pinDisabled === true,
						title: pinned ? "取消固定：重新收进本页" : "固定到设置左侧栏，单独占一行",
					},
					pinned ? "已固定" : "固定",
				),
			);
		}

		/**
		 * 手工选择区：列出已固定到左侧栏的分页。
		 * 位置刻意紧跟在「临时显示全部分页」之后 —— 前者是一次性全显示，
		 * 这里才是持久化的逐条选择。
		 *
		 * 一个都没有时整块不渲染（连标题也不渲染）：空着的「固定在左侧栏显示 · 0」加一句
		 * 教学提示只是白占一行。发现路径交给每张卡片右侧那颗「固定」按钮，以及页面顶部
		 * 那句说明里的提示，所以隐藏它不牺牲可发现性。
		 *
		 * 「固定设置已保存：…」由调用方经 notice 传进来，渲染在本块最后一行（说明之下）：
		 * 它是对这一块内容的写盘回执，跟着这一块走而不是飘在页面顶端。
		 */
		function PinnedPicker(props) {
			var items = Array.isArray(props.items) ? props.items : [];
			if (items.length === 0) return null;
			var disabled = props.disabled === true;
			var notice = typeof props.notice === "string" ? props.notice : "";
			return h(
				"section",
				{ className: "hub-group hub-pinned" },
				h("h3", { className: "hub-group-title" }, "固定在左侧栏显示 · " + items.length),
				h(
					"div",
					{ className: "hub-chips" },
					items.map(function (item) {
						return h(
							"span",
							{ className: "hub-chip", key: item.id },
							h("span", { className: "hub-chip-label" }, item.label),
							h(
								"button",
								{
									type: "button",
									className: "hub-chip-remove",
									onClick: function () {
										togglePinned(item.id);
									},
									disabled: disabled,
									"aria-label": "取消固定 " + item.label,
									title: "取消固定",
								},
								"×",
							),
						);
					}),
				),
				h("p", { className: "hub-note" }, "这些分页不受收纳影响，会单独出现在设置左侧栏里；点「×」把它们收回本页。"),
				notice !== "" ? h("p", { className: "hub-note" }, notice) : null,
			);
		}

		/** 一个分组（本地/非本地/未识别），空组不渲染。 */
		function HubGroup(props) {
			var items = props.items;
			if (!Array.isArray(items) || items.length === 0) return null;
			return h(
				"section",
				{ className: "hub-group" },
				h("h3", { className: "hub-group-title" }, GROUP_TITLES[props.group] + " · " + items.length),
				h(
					"ul",
					{ className: "hub-list" },
					items.map(function (item) {
						return h(HubItem, {
							key: item.id,
							item: item,
							group: props.group,
							badge: props.badge,
							pinned: props.pins.indexOf(item.id) >= 0,
							pinDisabled: props.pinDisabled === true,
						});
					}),
				),
			);
		}

		/**
		 * 主侧栏「取消固定」记忆开关卡片（渲染在收纳页顶部）。
		 *
		 * 开关本身是 button[role=switch] + 轨道/旋钮：不用宿主的 Switch 组件，
		 * 是因为本插件刻意不 import 任何 @deepseek-ai/* 包（link: 安装时不必依赖
		 * profile 的模块解析），颜色走与本页其余部分相同的主题变量 + 兜底值。
		 */
		function SidebarMemoryCard() {
			var snapshot = useHubState();
			var on = snapshot.memEnabled === true;
			var status = snapshot.memStatus;
			var disabled = status === "loading";
			var trackStyle = {
				position: "relative",
				display: "inline-block",
				width: 36,
				height: 20,
				borderRadius: 999,
				boxSizing: "border-box",
				background: on ? "var(--dsw-alias-brand-primary, #0f1115)" : "var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.16))",
				border: on ? "1px solid var(--dsw-alias-brand-primary, #0f1115)" : "1px solid rgba(127,127,127,.32)",
				transition: "background-color .16s ease, border-color .16s ease",
			};
			var knobStyle = {
				position: "absolute",
				top: 2,
				left: on ? 19 : 2,
				width: 14,
				height: 14,
				borderRadius: 999,
				background: on ? "#fff" : "var(--dsw-alias-label-secondary, rgba(127,127,127,1))",
				boxShadow: "0 1px 2px rgba(0,0,0,.18)",
				transition: "left .16s ease, background-color .16s ease",
			};
			var statusText = "";
			if (status === "loading") {
				statusText = "正在连接主侧栏…";
			} else if (status === "unsupported") {
				statusText = "当前环境拿不到主侧栏的固定接口，这个开关不会生效。";
			} else if (on) {
				statusText = "已记住 " + snapshot.memUnpinned.length + " 个被取消固定的面板" +
					(snapshot.memUnpinned.length > 0 ? "：" + snapshot.memUnpinned.join("、") : "") + "。";
			} else {
				statusText = "未记住任何面板（开关关闭）。";
			}
			return h(
				"section",
				{ className: "hub-group hub-memory", "data-hub-memory": "1" },
				h("h3", { className: "hub-group-title" }, "记住主侧栏的取消固定"),
				h(
					"p",
					{ className: "hub-note" },
					"开启后，在主侧栏对插件面板点「取消固定」，重启 DSH 后它保持收起，不会再冒出来。" +
						"关闭则回到原生行为：取消固定只在本次运行内有效。",
				),
				h(
					"div",
					{ style: { display: "flex", alignItems: "center", gap: "8px", margin: "10px 0 6px" } },
					h(
						"button",
						{
							type: "button",
							role: "switch",
							"aria-checked": on ? "true" : "false",
							"aria-label": "记住主侧栏的取消固定",
							"data-hub-memory-switch": "1",
							disabled: disabled,
							onClick: function () {
								memSetEnabled(!on);
							},
							style: {
								flex: "none",
								padding: 0,
								border: "none",
								background: "transparent",
								cursor: disabled ? "default" : "pointer",
								opacity: disabled ? 0.5 : 1,
							},
						},
						h("span", { style: trackStyle }, h("span", { style: knobStyle })),
					),
					h("span", { className: "hub-note" }, on ? "已开启" : "已关闭"),
				),
				h("p", { className: "hub-note" }, statusText),
				snapshot.memNotice !== "" ? h("p", { className: "hub-note" }, snapshot.memNotice) : null,
				snapshot.memError !== "" ? h("p", { className: "hub-error" }, snapshot.memError) : null,
			);
		}

		/** 设置侧栏「第三方插件」页：左侧栏被收纳分页的总入口。 */
		function HubSection() {
			var snapshot = useHubState();
			var groups = snapshot.groups;
			var total = groups.local.length + groups.remote.length + groups.unknown.length;
			var refresh = function () {
				setState({ status: "loading", error: "" });
				var scope = activeScope;
				if (scope === null) {
					setState({ status: "error", error: "slots 服务不可用" });
					return;
				}
				scheduleResolve(scope, 0);
			};
			var toggleShowAll = function () {
				setState({ showAll: snapshot.showAll !== true });
				applyRail();
			};
			var statusLine = null;
			var pinned = pinnedItems(groups, snapshot.pins);
			var hiddenNow = effectiveHiddenIds(snapshot.hiddenIds, snapshot.pins).length;
			if (snapshot.status === "error") {
				statusLine = h("p", { className: "hub-error" }, "读不到安装来源（" + snapshot.error + "）：已保持原生左侧栏，一个分页都没有收纳。");
			} else if (snapshot.status === "loading") {
				statusLine = h("p", { className: "hub-note" }, "正在识别安装来源…");
			} else {
				statusLine = h("p", { className: "hub-note" },
					"左侧栏已收纳 " + hiddenNow + " 个第三方分页" +
						(pinned.length > 0 ? "，" + pinned.length + " 个已固定单独显示" : "") +
						(snapshot.showAll === true ? "（当前临时全部显示）" : "") +
						(snapshot.resolvedAt > 0 ? "，识别于 " + new Date(snapshot.resolvedAt).toLocaleTimeString() : ""));
			}
			var pinDisabled = snapshot.status !== "ready" || snapshot.pinsBusy === true;
			// 固定数为 0 时整块「固定」区域不渲染（详见 PinnedPicker）。发现路径交给卡片右侧
			// 的「固定」按钮与上面那句说明。写入中 / 写失败的提示不受这条规则影响：
			// 它们说的是「你刚才那次操作出问题了」，跟当前有没有固定项无关。
			// 写盘回执跟着那块内容走：传进 PinnedPicker 渲染在说明之下（页面顶端不再有它）；
			// 固定项为空时 PinnedPicker 自己返回 null，这行回执自然也不出现。
			var saveNotice = snapshot.pinsError === "" && snapshot.pinsBusy !== true && snapshot.pinsUpdatedAt > 0
				? "固定设置已保存：" + new Date(snapshot.pinsUpdatedAt).toLocaleString()
				: "";
			return h(
				"div",
				{ className: "hub-root" },
				h(
					"header",
					null,
					h("h2", { className: "hub-title" }, HUB_TITLE),
					h("p", { className: "hub-desc" },
						"所有第三方插件注册的设置分页都收在这里：左侧栏只留一个入口，按安装来源分组。" +
							"点卡片即进入该插件的原生设置页；想让某个分页单独留在左侧栏，点它右侧的「固定」。" +
							"跳转后点左侧栏的「" + HUB_TITLE + "」即可返回。"),
				),
				h(SidebarMemoryCard, null),
				h(
					"div",
					{ className: "hub-toolbar" },
					h("button", { type: "button", className: "hub-btn", onClick: refresh }, "重新识别"),
					h("button", { type: "button", className: "hub-btn", onClick: toggleShowAll },
						snapshot.showAll === true ? "恢复收纳" : "临时显示全部分页"),
					h("span", { className: "hub-note" }, total > 0 ? "共 " + total + " 个" : ""),
				),
				statusLine,
				snapshot.resolveError !== "" ? h("p", { className: "hub-error" }, snapshot.resolveError) : null,
				snapshot.pinsNotice !== "" ? h("p", { className: "hub-note" }, snapshot.pinsNotice) : null,
				snapshot.pinsError !== "" ? h("p", { className: "hub-error" }, snapshot.pinsError) : null,
				h(PinnedPicker, { items: pinned, disabled: pinDisabled, notice: saveNotice }),
				h(HubGroup, { group: "local", items: groups.local, badge: "本地", pins: snapshot.pins, pinDisabled: pinDisabled }),
				h(HubGroup, { group: "remote", items: groups.remote, badge: "远程", pins: snapshot.pins, pinDisabled: pinDisabled }),
				h(HubGroup, { group: "unknown", items: groups.unknown, badge: "未知", pins: snapshot.pins, pinDisabled: pinDisabled }),
				snapshot.status === "ready" && total === 0
					? h("p", { className: "hub-note" }, "当前没有需要收纳的第三方分页：安装带设置页的插件后，它会自动出现在这里。")
					: null,
			);
		}
		//#endregion

		/** 当前 slots 作用域（收纳页的「重新识别」按钮要用它读账本）。 */
		var activeScope = null;

		/**
		 * 设置侧栏图标的自 Pin（替代给核心打补丁）。
		 *
		 * `settings.section` 契约没有 icon 字段：核心只读 id/label/order，navIcon(id)
		 * 是硬编码映射，未知 id 一律落齿轮，市场插件也全是齿轮。给核心 bundle 打补丁
		 * 不可靠——DSH runtime 重新解包、或别的插件装卸自己的补丁，都会把它冲掉
		 * （runtime 下留一堆 `.dsh-*.bak` 遗物就是证据）。
		 *
		 * 运行时按「导航格标签文本」找到自己的 cell，原地改写那个 <svg>：保留外壳给的
		 * 元素/类名/尺寸，只换几何，不依赖外壳的哈希类名。MutationObserver 应对外壳
		 * 重渲染导航时把齿轮换回来的情况。注意 applyRail() 只改 button 属性、不碰
		 * svg，所以两者互不干扰。
		 */
		function pinNavGlyph(labels, mark, glyph) {
			if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
			var applyGlyph = function () {
				// 便宜的前置判断：导航只在设置面板打开时才存在。
				if (document.querySelector('[role="dialog"]') === null) return;
				var cells = Array.from(document.querySelectorAll('[role="dialog"] nav button'));
				for (var i = 0; i < cells.length; i++) {
					var cell = cells[i];
					// svg 不贡献文本，所以 textContent 就是导航标签。
					if (labels.indexOf(cell.textContent.trim()) < 0) continue;
					var svg = cell.querySelector("svg");
					if (svg === null || svg.getAttribute(mark) === "1") continue;
					// glyph() 是纯函数、返回标记：它在任何 DOM 变动之前跑完，所以抛错时
					// 外壳自己的图标原封不动，不会把导航格清空。
					var spec;
					try {
						spec = glyph();
					} catch (error) {
						console.warn("[dsh-settings-plugin-hub] nav glyph failed; keeping the shell icon", error);
						continue;
					}
					svg.setAttribute("viewBox", spec.viewBox);
					svg.setAttribute("fill", "none");
					if (spec.stroke) {
						svg.setAttribute("stroke", spec.stroke);
						svg.setAttribute("stroke-width", spec.strokeWidth || "1.8");
						svg.setAttribute("stroke-linecap", "round");
						svg.setAttribute("stroke-linejoin", "round");
					}
					svg.innerHTML = spec.markup;
					svg.setAttribute("aria-hidden", "true");
					svg.setAttribute(mark, "1");
				}
			};
			applyGlyph();
			new MutationObserver(applyGlyph).observe(document.body, { childList: true, subtree: true });
		}

		/**
		 * 「第三方插件」分页的侧栏图标几何：IconCordisPluginOutline14（四向展开箭头，
		 * 自带 <defs><clipPath>）。数值从 DSH primitives 机械抽取并经 chromium 渲染验收，
		 * 不要手改；没有 stroke —— 形状全部 fill="currentColor"。
		 */
		function navGlyph() {
			return {
				viewBox: "0 0 14 14",
				markup: '<g clip-path="url(#clip0_1840_45990)">'
					+ '<path d="M3.03426 5.66661L1.70084 7.00003L3.0315 8.33069L2.14762 9.21457L-0.0669245 7.00003L2.15038 4.78273L3.03426 5.66661ZM7 14.067L4.77924 11.8462L5.66313 10.9623L7 12.2992L8.33342 10.9658L9.2173 11.8496L7 14.067ZM11.8489 9.21803L10.965 8.33414L12.2992 7.00003L10.9623 5.66316L11.8462 4.77927L14.0669 7.00003L11.8489 9.21803ZM8.33066 3.03153L7 1.70087L5.66589 3.03498L4.782 2.1511L7 -0.0668945L9.21454 2.14765L8.33066 3.03153Z" fill="currentColor"></path>'
					+ '<rect x="5.98535" y="5.98535" width="2.02942" height="2.02942" fill="currentColor"></rect>'
					+ '</g>'
					+ '<defs><clipPath id="clip0_1840_45990"><rect width="14" height="14" fill="currentColor"></rect></clipPath></defs>',
			};
		}

		/**
		 * 浏览器插件入口。
		 * @param {object} ctx - 客户端 cordis 上下文（提供 slots 服务）。
		 */
		function apply(ctx) {
			installStyles();
			// 主侧栏「取消固定」记忆：先把保存值读进 store，再去连主侧栏。
			setState({ memEnabled: memReadEnabled(), memUnpinned: memReadUnpinned() });
			// 设置侧栏图标：契约没有 icon 字段，不 Pin 就是齿轮。从这里 Pin，DSH 升级/装卸都不丢。
			pinNavGlyph(["第三方插件"], "data-plugin-hub-nav-icon", navGlyph);
			ctx.inject(["slots"], function (scope) {
				activeScope = scope;
				scope.slots.inject("settings.section", function () {
					return scope.slots.register(
						{ name: "settings.section", id: SECTION_ID, order: 1000, label: function () { return HUB_TITLE; } },
						HubSection,
					);
				});
				scope.effect(function () {
					var off = scope.slots.subscribe("settings.section", function () {
						scheduleResolve(scope, RESOLVE_DEBOUNCE_MS);
					});
					return function () {
						off();
					};
				}, "settings-plugin-hub: settings.section ledger");
				scheduleResolve(scope, 0);
				scope.effect(function () {
					applyRail();
				}, "settings-plugin-hub: first rail pass");
				scope.effect(function () {
					// apply() 这一刻主侧栏可能还没注册；定时重试 + 订阅 slot 变化双保险。
					var attempts = [0, 150, 500, 1500, 4000];
					var timers = attempts.map(function (ms, index) {
						return setTimeout(function () {
							var attached = memAttach(scope);
							if (!attached && index === attempts.length - 1) {
								setState({ memStatus: "unsupported" });
							}
						}, ms);
					});
					var off = function () {};
					try {
						var maybe = scope.slots.subscribe("sidebar", function () {
							memAttach(scope);
						});
						if (typeof maybe === "function") off = maybe;
					} catch (error) {
						/* 订阅失败靠上面的定时重试 */
					}
					return function () {
						timers.forEach(function (timer) {
							clearTimeout(timer);
						});
						off();
						memDetach();
					};
				}, "settings-plugin-hub: sidebar unpin memory");
			});
			ctx.effect(installRailWatcher, "settings-plugin-hub: rail watcher");
		}

		exports.name = "dsh-settings-plugin-hub-client";
		exports.apply = apply;
		/** 单测接口：侧栏图标 Pin（宿主只消费 apply）。 */
		exports.pinNavGlyph = pinNavGlyph;
		/** 单测接口：纯逻辑 + store + DOM 动作（不改变运行时语义）。 */
		exports.__internals = {
			SECTION_ID: SECTION_ID,
			ATTR_SECTION: ATTR_SECTION,
			ATTR_HIDDEN: ATTR_HIDDEN,
			labelOf: labelOf,
			registrantOf: registrantOf,
			rowsFromEntries: rowsFromEntries,
			normalizeGroups: normalizeGroups,
			allGroupIds: allGroupIds,
			normalizePinList: normalizePinList,
			effectiveHiddenIds: effectiveHiddenIds,
			pinnedItems: pinnedItems,
			isPinned: isPinned,
			putPins: putPins,
			togglePinned: togglePinned,
			planRail: planRail,
			buttonLabel: buttonLabel,
			safeId: safeId,
			isSettingsRail: isSettingsRail,
			settingsDialog: settingsDialog,
			navButtons: navButtons,
			getState: getState,
			setState: setState,
			subscribe: subscribe,
			applyRail: applyRail,
			openSection: openSection,
			resolveNow: resolveNow,
			scheduleResolve: scheduleResolve,
			installRailWatcher: installRailWatcher,
			HubSection: HubSection,
			PinnedPicker: PinnedPicker,
			SidebarMemoryCard: SidebarMemoryCard,
			normalizeUnpinned: normalizeUnpinned,
			memReadEnabled: memReadEnabled,
			memReadUnpinned: memReadUnpinned,
			memWriteEnabled: memWriteEnabled,
			memWriteUnpinned: memWriteUnpinned,
			memSetEnabled: memSetEnabled,
			memApplySaved: memApplySaved,
			memAttach: memAttach,
			memDetach: memDetach,
			readSidebarFace: readSidebarFace,
			currentUnpinned: currentUnpinned,
		};
		return module.exports;
	},
});
