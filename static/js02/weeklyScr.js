/* ==================================================================
   生产周报 weeklyScr.js
   - 按自然周（周一~周日）展示：吨锂电耗 / 汽耗 / 辅料单耗
   - 布局：左两张趋势图（上下）+ 右 unitcost 同款周单耗表
   - 表头「选择周」用 ISO 周（每年 52/53 周），默认上一周
   - 数据接口：/api/weekly/all?start&end
   ================================================================== */
(function () {
    "use strict";

    const COLORS = {
        elec: "#2b579a",
        steam: "#e0a030",
        aux: {
            "硫酸": "#1d9e75",
            "液碱": "#7b6cd9",
            "除氟剂": "#d9534f",
            "碳酸钠": "#3fb3c4"
        }
    };

    // 周表指标：qty=周消耗量, val=周单耗
    const METRICS = [
        { grp: "能源消耗", key: "电耗", qty: "elec", val: "elecPerT", unit: "kWh", base: "÷ 车间产出", digit: 2, color: COLORS.elec },
        { key: "汽耗", qty: "steam", val: "steamPerT", unit: "t", base: "÷ 车间产出", digit: 3, color: COLORS.steam },
        { grp: "辅料消耗", key: "硫酸", qty: "aux", val: "auxPerT", unit: "t", base: "×1.84 折吨 ÷ 产出", digit: 4, color: COLORS.aux["硫酸"] },
        { key: "液碱", qty: "aux", val: "auxPerT", unit: "t", base: "×1.35 折吨 ÷ 产出", digit: 4, color: COLORS.aux["液碱"] },
        { key: "除氟剂", qty: "aux", val: "auxPerT", unit: "t", base: "÷ 车间产出", digit: 4, color: COLORS.aux["除氟剂"] },
        { key: "碳酸钠", qty: "aux", val: "auxPerT", unit: "t", base: "÷ 车间产出", digit: 4, color: COLORS.aux["碳酸钠"] }
    ];

    let rows = [];        // 选定年份全部有数据的周（按周一排序）
    let chartPower = null;
    let chartAux = null;
    let chartType = "line";   // 图表类型：line 折线图 / bar 柱状图（与 unitcost 同款）

    /* ---------- 工具 ---------- */
    const $ = id => document.getElementById(id);
    const pad2 = n => String(n).padStart(2, "0");

    function esc(s) {
        return String(s == null ? "" : s).replace(/[&<>"]/g,
            c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    }

    function isoToSlash(s) {
        return (s || "").replace(/-/g, "/");
    }

    function slashToIso(s) {
        return (s || "").replace(/\//g, "-");
    }

    function fx(v, d) {
        return v === null || v === undefined ? '<span class="na">—</span>' : Number(v).toFixed(d);
    }

    /* ---------- ISO 周（周一~周日，每年 52/53 周） ---------- */
    function isoInfo(d) {
        const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
        t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7) + 3); // 移到该周周四
        const year = t.getUTCFullYear();
        const jan4 = new Date(Date.UTC(year, 0, 4));
        jan4.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7)); // 第 1 周周一
        const week = Math.round((t - jan4) / (7 * 86400000)) + 1;
        return { year, week };
    }

    function isoMonday(year, week) {
        const jan4 = new Date(Date.UTC(year, 0, 4));
        jan4.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (week - 1) * 7);
        return jan4; // UTC 周一
    }

    function isoValue(year, week) {
        return year + "-W" + pad2(week);
    }

    function parseIsoValue(v) {
        const m = /^(\d{4})-W(\d{2})$/.exec(v || "");
        return m ? { year: +m[1], week: +m[2] } : null;
    }

    function mondayStr(ymd) {
        const d = new Date((ymd || "").replace(/\//g, "-") + "T00:00:00Z");
        if (isNaN(d)) return null;
        d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
        return d.toISOString().slice(0, 10).replace(/-/g, "/");
    }

    function defaultWeekInput() {
        const prev = new Date();
        prev.setDate(prev.getDate() - 7);          // 默认上一周（上一个完整周）
        const info = isoInfo(prev);
        return isoValue(info.year, info.week);
    }

    function defaultRange() {
        const today = new Date();
        const off = (today.getDay() + 6) % 7;      // 周一=0
        const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - off);
        const start = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() - 7 * 7);  // 本周起往前推 7 周，共 8 个周
        const f = d => d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
        return { start: f(start), end: f(today) };
    }

    function selInfo() {
        const v = parseIsoValue($("weekPick").value) || (() => {
            const i = isoInfo(new Date(Date.now() - 7 * 86400000));
            return i;
        })();
        const monday = isoMonday(v.year, v.week);
        const sunday = new Date(monday.getTime() + 6 * 86400000);
        const f = d => d.toISOString().slice(0, 10).replace(/-/g, "/");
        return {
            year: v.year, week: v.week,
            monday: f(monday), sunday: f(sunday),
            label: f(monday).slice(5) + "~" + f(sunday).slice(5)
        };
    }

    /* ---------- 加载 ---------- */
    async function load() {
        const sel = selInfo();
        const s = isoToSlash($("startDate").value);
        const e = isoToSlash($("endDate").value);
        // 取「趋势图范围 ∪ 所选周所在年份」的完整数据，图表和周表共用
        const start = [s, sel.year + "/01/01"].sort()[0];
        const end = [e, sel.year + "/12/31"].sort().pop();
        const r = await fetch(`/api/weekly/all?start=${start}&end=${end}`);
        const j = await r.json();
        if (j.code !== 0) throw new Error(j.msg || "加载失败");
        rows = j.data.rows || [];
        render(sel);
    }

    /* ---------- 渲染 ---------- */
    function render(sel) {
        renderKpi(sel);
        renderCharts();
        renderTable(sel);
        renderNarrative(sel);
    }

    function pctChange(cur, prev) {
        if (cur === null || cur === undefined || prev === null || prev === undefined || !prev) return null;
        return cur / prev - 1;
    }

    function pill(v) {
        if (v === null || v === undefined) return '<span class="pill na">—</span>';
        const pct = Math.round(v * 1000) / 10;
        const cls = pct > 0.05 ? "bad" : (pct < -0.05 ? "good" : "flat");
        const arrow = pct > 0.05 ? "↑" : (pct < -0.05 ? "↓" : "");
        return `<span class="pill ${cls}">${arrow}${Math.abs(pct)}%</span>`;
    }

    function footPct(v) {
        if (v === null) return "上周无对比数据";
        const pct = Math.round(v * 1000) / 10;
        const cls = pct > 0 ? "up" : (pct < 0 ? "down" : "");
        const arrow = pct > 0 ? "↑" : (pct < 0 ? "↓" : "");
        return `环比上周 <span class="${cls}">${arrow}${Math.abs(pct)}%</span>`;
    }

    function findIdx(sel) {
        return rows.findIndex(r => r.monday === sel.monday);
    }

    function renderKpi(sel) {
        const i = findIdx(sel);
        const r = i >= 0 ? rows[i] : null;
        const prev = i > 0 ? rows[i - 1] : null;
        const setKpi = (id, val, footId, cur, pv, nullLabel) => {
            const missing = val === null || val === undefined;
            $(id).innerText = missing ? "—" : val;
            $(footId).innerHTML = missing ? (nullLabel || "无对比数据") : footPct(pctChange(cur, pv));
        };
        setKpi("kpiLiOut", r && r.liOut, "kpiLiOutFoot", r && r.liOut, prev && prev.liOut, "该周无产出数据");
        setKpi("kpiElec", r && r.elecPerT, "kpiElecFoot", r && r.elecPerT, prev && prev.elecPerT, "该周电表未抄表");
        setKpi("kpiSteam", r && r.steamPerT, "kpiSteamFoot", r && r.steamPerT, prev && prev.steamPerT, "该周蒸汽未抄表");
        $("kpiRange").innerText = sel.monday + " ~ " + sel.sunday;
        $("kpiRangeFoot").innerText = `第 ${sel.week} 周 · 共 ${rows.length} 周数据`;
    }

    /* ---------- 左图 ---------- */
    function renderCharts() {
        const s = isoToSlash($("startDate").value);
        const e = isoToSlash($("endDate").value);
        const cr = rows.filter(r => r.start >= s && r.start <= e);
        const labels = cr.map(r => r.label);
        const mk = id => {
            const dom = $(id);
            const old = echarts.getInstanceByDom(dom);
            if (old) old.dispose();
            return echarts.init(dom);
        };

        chartPower = mk("chartPower");
        chartPower.setOption({
            color: [COLORS.elec, COLORS.steam],
            tooltip: { trigger: "axis" },
            legend: { top: 2, textStyle: { fontSize: 11.5, color: "#5a6472" } },
            grid: { left: 54, right: 50, top: 30, bottom: 24 },
            xAxis: { type: "category", data: labels, boundaryGap: chartType !== "line", axisLabel: { fontSize: 11 } },
            yAxis: [
                { type: "value", name: "kWh/t", axisLabel: { fontSize: 11 }, nameTextStyle: { fontSize: 11 } },
                { type: "value", name: "t/t", axisLabel: { fontSize: 11 }, nameTextStyle: { fontSize: 11 }, splitLine: { show: false } }
            ],
            series: [
                { name: "吨锂电耗", type: chartType, smooth: chartType === "line", data: cr.map(r => r.elecPerT),
                  areaStyle: chartType === "line" ? { opacity: 0.10 } : undefined, connectNulls: false },
                { name: "吨锂汽耗", type: chartType, smooth: chartType === "line", yAxisIndex: 1,
                  data: cr.map(r => r.steamPerT), connectNulls: false }
            ]
        });

        const auxKeys = cr.length && cr[0].auxPerT ? Object.keys(cr[0].auxPerT) : [];
        chartAux = mk("chartAux");
        chartAux.setOption({
            color: auxKeys.map(k => COLORS.aux[k] || "#2b579a"),
            tooltip: { trigger: "axis" },
            legend: { top: 2, textStyle: { fontSize: 11.5, color: "#5a6472" } },
            grid: { left: 54, right: 24, top: 30, bottom: 24 },
            xAxis: { type: "category", data: labels, boundaryGap: chartType !== "line", axisLabel: { fontSize: 11 } },
            yAxis: { type: "value", name: "t/t", axisLabel: { fontSize: 11 }, nameTextStyle: { fontSize: 11 } },
            series: auxKeys.map(k => ({
                name: k, type: chartType, smooth: chartType === "line", connectNulls: false,
                data: cr.map(r => r.auxPerT[k]), areaStyle: chartType === "line" ? { opacity: 0.06 } : undefined
            }))
        });
    }

    /* ---------- 右表 ---------- */
    function qtyOf(m, r) {
        if (!r) return null;
        if (m.qty === "aux") return r.aux[m.key];
        return r[m.qty];
    }

    function valOf(m, r) {
        if (!r) return null;
        if (m.val === "auxPerT") return r.auxPerT[m.key];
        return r[m.val];
    }

    function spark(m, idx) {
        const from = Math.max(0, idx - 7);
        const vals = rows.slice(from, idx + 1).map(r => valOf(m, r));
        const pts = vals.filter(v => v !== null && v !== undefined);
        if (pts.length < 2) return '<span class="na">—</span>';
        const lo = Math.min.apply(null, pts), hi = Math.max.apply(null, pts);
        const span = (hi - lo) || 1;
        const coords = vals.map((v, i) => (v === null || v === undefined) ? null :
            ((i / (vals.length - 1) * 62).toFixed(1) + "," + (18 - (v - lo) / span * 14).toFixed(1))
        ).filter(Boolean);
        return `<svg width="64" height="22" viewBox="0 0 64 22" aria-hidden="true">` +
            `<polyline points="${coords.join(" ")}" fill="none" stroke="${m.color}" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
    }

    function statusOf(ratio) {
        if (ratio === null || ratio === undefined) return { cls: "tag-flat", txt: "—" };
        if (ratio > 0.25) return { cls: "tag-bad", txt: "超耗" };
        if (ratio > 0.10) return { cls: "tag-warn", txt: "偏高" };
        if (ratio < -0.10) return { cls: "tag-ok", txt: "节约" };
        return { cls: "tag-flat", txt: "正常" };
    }

    function renderTable(sel) {
        const idx = findIdx(sel);
        const r = idx >= 0 ? rows[idx] : null;
        const prev = idx > 0 ? rows[idx - 1] : null;
        if (!r) {
            $("weekBody").innerHTML = `<tr><td colspan="9" class="empty">第 ${sel.week} 周（${sel.monday}~${sel.sunday}）暂无数据</td></tr>`;
            $("tableSub").innerText = "—";
            $("tblNote").innerHTML = "";
            return;
        }
        $("tableSub").innerText = r.label + " · 碳酸锂车间产出 " + Number(r.liOut).toFixed(1) + " t";

        let html = "";
        METRICS.forEach((m, i) => {
            if (m.grp) {
                html += `<tr class="grp"><td colspan="9">${m.grp}<span class="hint">${m.grp === "能源消耗" ? "底数差×倍率，与水电汽页同口径" : "硫酸×1.84 · 液碱×1.35 折吨"}</span></td></tr>`;
            }
            const q = qtyOf(m, r);
            const u = valOf(m, r);
            const up = valOf(m, prev);
            const mom = pctChange(u, up);

            // 前 4 周均值（不含所选周，跳过缺值周）
            const win = rows.slice(Math.max(0, idx - 4), idx)
                .map(x => valOf(m, x)).filter(v => v !== null && v !== undefined);
            const avg = win.length ? win.reduce((a, b) => a + b, 0) / win.length : null;
            const ratio = (avg && u !== null) ? u / avg - 1 : null;
            const missingU = u === null || u === undefined;
            const zeroQ = q !== null && q !== undefined && Number(q) === 0; // 0 视作未录入，不参与判定
            const naTxt = (m.qty === "elec" || m.qty === "steam") ? "未抄表" : "无数据";
            // 能耗行缺值优先标「未抄表」；辅料消耗量 0 才标「未录入」
            const st = missingU ? { cls: "tag-na", txt: naTxt } :
                (zeroQ ? { cls: "tag-na", txt: "未录入" } : statusOf(ratio));
            const avgCell = avg === null ? fx(null, m.digit) :
                fx(Number(avg.toFixed(m.digit)), m.digit) +
                `<span style="color:#c3c9d2;font-size:10px;margin-left:3px;">${win.length}周</span>`;

            html += `<tr>` +
                `<td><span class="mat-name">${m.key}</span><span class="mat-base">${m.base}</span></td>` +
                `<td class="v-qty">${q === null || q === undefined ? "—" : Number(q).toFixed(m.qty === "elec" ? 0 : 2) + '<span class="un">' + m.unit + "</span>"}</td>` +
                `<td class="v-now">${fx(u, m.digit)}</td>` +
                `<td>${fx(up, m.digit)}</td>` +
                `<td>${pill(mom)}</td>` +
                `<td>${avgCell}</td>` +
                `<td>${pill(ratio)}</td>` +
                `<td style="text-align:center">${spark(m, idx)}</td>` +
                `<td style="text-align:center"><span class="tag ${st.cls}">${st.txt}</span></td>` +
                `</tr>`;
        });
        $("weekBody").innerHTML = html;

        $("tblNote").innerHTML =
            `<span>折算基准：碳酸锂车间产出 <b>${Number(r.liOut).toFixed(1)} t</b></span>` +
            `<span class="dot"></span><span>硫酸 ×1.84、液碱 ×1.35 折吨</span>` +
            `<span class="dot"></span><span>状态以「前4周均值（不含本周）」为基准：+25% 超耗 / +10% 偏高 / −10% 节约</span>`;
    }

    /* ---------- 数据解读 ---------- */
    function pctStr(v) {
        if (v === null || v === undefined) return "—";
        const p = Math.round(v * 1000) / 10;
        return (p > 0 ? "↑" : (p < 0 ? "↓" : "")) + Math.abs(p) + "%";
    }

    function renderNarrative(sel) {
        const body = $("narBody");
        if (!body) return;
        const idx = findIdx(sel);
        const r = idx >= 0 ? rows[idx] : null;
        const prev = idx > 0 ? rows[idx - 1] : null;
        $("narSub").textContent = r ? r.label + " · 共 " + METRICS.length + " 项指标" : "—";

        if (!r) {
            body.innerHTML = '<div class="nar-empty">第 ' + sel.week + " 周（" + sel.monday + "~" +
                sel.sunday + "）暂无数据，无法生成解读。</div>";
            return;
        }

        // 与右表同源的事实集（分母为前4周均值）
        const facts = METRICS.map(m => {
            const u = valOf(m, r);
            const up = valOf(m, prev);
            const win = rows.slice(Math.max(0, idx - 4), idx)
                .map(x => valOf(m, x)).filter(v => v !== null && v !== undefined);
            const avg = win.length ? win.reduce((a, b) => a + b, 0) / win.length : null;
            return {
                m: m, u: u, up: up, avg: avg, q: qtyOf(m, r),
                mom: pctChange(u, up),
                ratio: (u !== null && u !== undefined && avg) ? u / avg - 1 : null
            };
        }).filter(f => f.q !== null && f.q !== undefined && f.q > 0 &&
            f.u !== null && f.u !== undefined && f.u > 0 && f.ratio !== null);

        if (!facts.length) {
            body.innerHTML = '<div class="nar-empty">所选周无可比数据：电耗/汽耗可能尚未抄表，或辅料消耗量为 0，' +
                "无法计算单耗与周均值对比。</div>";
            return;
        }

        const over = facts.filter(f => f.ratio > 0.25).sort((a, b) => b.ratio - a.ratio);
        const warn = facts.filter(f => f.ratio > 0.10 && f.ratio <= 0.25).sort((a, b) => b.ratio - a.ratio);
        const good = facts.filter(f => f.ratio < -0.10).sort((a, b) => a.ratio - b.ratio);

        /* 总览一句 */
        let sum;
        if (over.length) {
            sum = "本周 " + facts.length + " 项可比指标中 <b>" + over.length + " 项超耗</b>（高于前4周均值 25% 以上）" +
                (warn.length ? "，另 " + warn.length + " 项偏高" : "") +
                "；最突出的是 <b>" + over[0].m.key + "</b>（" + pctStr(over[0].ratio) + "）。";
        } else if (warn.length) {
            sum = "本周 " + facts.length + " 项可比指标均在前4周均值 ±25% 内，<b>" + warn.length +
                " 项偏高</b>，<b>" + warn[0].m.key + "</b> 居首（" + pctStr(warn[0].ratio) + "）。";
        } else if (good.length === facts.length) {
            sum = "本周 " + facts.length + " 项可比指标<b>全部低于前4周均值 10% 以上</b>，整体消耗水平偏优。";
        } else if (good.length) {
            sum = "本周 " + facts.length + " 项可比指标均未超耗，其中 " + good.length +
                " 项低于前4周均值 10% 以上，消耗水平偏优。";
        } else {
            sum = "本周 " + facts.length + " 项可比指标单耗全部落在前4周均值 ±10% 内，消耗水平平稳。";
        }
        // 不完整周提醒（所选周周日尚未到来）
        const today = new Date();
        const todayStr = today.getFullYear() + "/" + pad2(today.getMonth() + 1) + "/" + pad2(today.getDate());
        if (sel.sunday > todayStr) {
            sum = '<span class="hl-warn">本周尚未结束，数据为截至今日的部分周口径，对比参考意义有限。</span>' + sum;
        }

        const out = [];

        // 0) 电/汽缺抄提醒（事实集不含它们，单独点出来）
        const missingEnergy = METRICS
            .filter(m => (m.qty === "elec" || m.qty === "steam") &&
                (valOf(m, r) === null || valOf(m, r) === undefined))
            .map(m => m.key);
        if (missingEnergy.length) {
            out.push({
                tone: "warn",
                html: "<b>" + missingEnergy.join("、") + "</b>本周未抄表，能耗指标不参与本次分析；" +
                    "请先在水电汽耗页补录表底读数。"
            });
        }
        const zeroItems = METRICS.filter(m => {
            const q = qtyOf(m, r);
            return q !== null && q !== undefined && Number(q) === 0 && m.qty !== "elec" && m.qty !== "steam";
        }).map(m => m.key);
        if (zeroItems.length) {
            out.push({
                tone: "warn",
                html: "<b>" + zeroItems.join("、") + "</b>本周消耗量为 0，按未录入处理，不参与单耗对比。"
            });
        }

        const fmt = f => Number(f.u).toFixed(f.m.digit);
        const fmtAvg = f => f.avg === null ? "—" : Number(f.avg).toFixed(f.m.digit);

        // 1) 最突出的超耗项
        if (over.length) {
            const f = over[0];
            let t = "<b>" + f.m.key + "</b> " + fmt(f) + "，较前4周均值 " + fmtAvg(f) +
                " 高 <span class=\"hl-bad\">" + pctStr(f.ratio) + "</span>";
            if (f.mom !== null && f.mom > 0.02) t += "，环比继续上升 " + pctStr(f.mom);
            else if (f.mom !== null && f.mom < -0.02) t += "，但环比已回落 " + pctStr(f.mom);
            out.push({ tone: "bad", html: t + "。" });
        }

        // 2) 环比涨幅最大项（不与第 1 条重复）
        const byMom = facts.filter(f => f.mom !== null && f.mom !== undefined).sort((a, b) => b.mom - a.mom);
        if (byMom.length && byMom[0].mom > 0.02 &&
            !(over.length && byMom[0].m.key === over[0].m.key)) {
            const f = byMom[0];
            out.push({
                tone: "bad",
                html: "<b>" + f.m.key + "</b>环比 <span class=\"hl-bad\">" + pctStr(f.mom) +
                    "</span>（上周 " + Number(f.up).toFixed(f.m.digit) + " → 本周 " + fmt(f) + "），为本周涨幅最大项。"
            });
        }

        // 3) 节约项
        if (good.length) {
            const f = good[0];
            out.push({
                tone: "good",
                html: "共 <b>" + good.length + "</b> 项低于前4周均值 10% 以上，其中 <b>" + f.m.key +
                    "</b> 降幅最大（<span class=\"hl-good\">" + pctStr(f.ratio) + "</span>）。"
            });
        }

        // 4) 能耗两项总览
        const power = facts.filter(f => f.m.key === "电耗" || f.m.key === "汽耗");
        if (power.length) {
            out.push({
                tone: "flat",
                html: power.map(f => "<b>" + f.m.key + "</b> " + fmt(f) +
                    "（环比 " + pctStr(f.mom) + "）").join("，") + "。"
            });
        }

        // 5) 近8周电耗走势（线性斜率）
        const eIdx = rows.findIndex(x => x.monday === r.monday);
        const hist = rows.slice(Math.max(0, eIdx - 7), eIdx + 1).map(x => x.elecPerT)
            .filter(v => v !== null && v !== undefined);
        if (hist.length >= 4) {
            const n = hist.length;
            const mx = (n - 1) / 2, my = hist.reduce((a, b) => a + b, 0) / n;
            let cov = 0, varx = 0;
            for (let k = 0; k < n; k++) { cov += (k - mx) * (hist[k] - my); varx += (k - mx) ** 2; }
            const slope = varx ? cov / varx : 0;
            const rel = my ? slope / my : 0;
            const trend = rel > 0.02 ? "上行" : (rel < -0.02 ? "下行" : "基本平稳");
            out.push({
                tone: rel < -0.02 ? "good" : (rel > 0.02 ? "bad" : "flat"),
                html: "近 " + n + " 周吨锂电耗均值 " + Number(my).toFixed(2) +
                    " kWh/t，整体呈<b>" + trend + "</b>走势。"
            });
        }

        body.innerHTML = '<div class="nar-sum">' + sum + "</div>" +
            out.map(o => `<div class="nar-item ${o.tone}"><span class="bar"></span><span class="tx">${o.html}</span></div>`).join("");
    }

    /* ---------- 事件 + 启动 ---------- */
    $("btnLine").onclick = () => {
        chartType = "line";
        $("btnLine").classList.add("active");
        $("btnBar").classList.remove("active");
        renderCharts();
    };
    $("btnBar").onclick = () => {
        chartType = "bar";
        $("btnBar").classList.add("active");
        $("btnLine").classList.remove("active");
        renderCharts();
    };
    $("btnExport").onclick = () => {
        const sel = selInfo();   // 导出当前所选周（2026 年第 53 周也适用）
        window.location.href = `/api/export/weekly?start=${sel.monday}&end=${sel.sunday}`;
    };
    $("weekPick").onchange = () => load().catch(showErr);
    $("startDate").onchange = () => load().catch(showErr);
    $("endDate").onchange = () => load().catch(showErr);
    window.addEventListener("resize", () => {
        if (chartPower) chartPower.resize();
        if (chartAux) chartAux.resize();
    });

    function showErr(e) {
        $("weekBody").innerHTML =
            '<tr><td colspan="9"><div class="empty">加载失败：' + esc(e.message) + "</div></td></tr>";
    }

    const def = defaultRange();
    $("startDate").value = def.start;
    $("endDate").value = def.end;
    $("weekPick").value = defaultWeekInput();
    load().catch(showErr);
})();
