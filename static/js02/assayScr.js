/* ============================================================
   化验数据页面脚本（/assay）
   ------------------------------------------------------------
   数据源：/api/assay/all?start&end → { rows:[{日期,批次,碳酸锂含量,水分,氟含量,磁性物质,锂金属锂,结果判定}], cols, head }
   布局与交互对齐 /data：
     左侧 指标切换（碳酸锂含量 / 水分 / 氟含量）
     右侧 日/周/月 · 折线图/柱状图 · 日期范围 · 搜索 · 导出
   口径：
     日 = 逐批明细（一个批次一个点）
     周/月 = 按 ISO 周 / 按月取均值，表格同步切换为聚合视图
   ============================================================ */
(function () {
    "use strict";

    var $ = function (id) { return document.getElementById(id); };

    var COLS = ["日期", "批次", "碳酸锂含量", "水分", "氟含量", "磁性物质", "锂金属锂", "结果判定"];
    // 表头：列名后括号内为参考限值（超出限值的数值在表格中标红）
    var HEAD = ["日期", "批次", "碳酸锂含量(99.2)", "水分(0.5)", "氟含量(400)", "磁性物质(1000)", "锂金属量（吨）", "结果判定"];
    var AGG_HEAD = ["期间", "批次数", "平均含量(99.2)", "平均水分(0.5)", "平均氟含量(400)", "平均磁性(1000)", "锂金属量（吨）", "合格率"];

    // 可切换的指标（field / 名称 / 单位 / 颜色 / 小数位）
    var METRICS = {
        li:    { field: "碳酸锂含量", name: "碳酸锂含量", unit: "%",   color: "#2b579a", dec: 2 },
        water: { field: "水分",       name: "水分",       unit: "%",   color: "#2f9e6b", dec: 3 },
        f:     { field: "氟含量",     name: "氟含量",     unit: "ppm", color: "#e08a1e", dec: 0 }
    };

    // 合格参考限值（超出即标红）：碳酸锂含量 < 99.2、水分 > 0.5、氟含量 > 400、磁性物质 > 1000
    var LIMITS = {
        li:    { dir: "lt", value: 99.2, name: "碳酸锂含量", text: "≥ 99.20%" },
        water: { dir: "gt", value: 0.5,  name: "水分",       text: "≤ 0.50%" },
        f:     { dir: "gt", value: 400,  name: "氟含量",     text: "≤ 400 ppm" },
        mag:   { dir: "gt", value: 1000, name: "磁性物质",   text: "≤ 1000 ppb" }
    };

    var state = { rows: [], metric: "li", period: "day", type: "line", chart: null };

    function fmt(v, d) {
        if (v === null || v === undefined || v === "" || isNaN(Number(v))) return "—";
        return Number(v).toFixed(d === undefined ? 2 : d);
    }
    function num(v) {
        if (v === null || v === undefined || v === "") return null;
        var n = Number(v);
        return isNaN(n) ? null : n;
    }
    function isPass(r) {
        var t = String(r["结果判定"] || "").trim();
        return t.indexOf("合格") >= 0 && t.indexOf("不合格") < 0;   // 排除「不合格」
    }
    function avg(arr) {
        var v = arr.filter(function (x) { return x !== null; });
        return v.length ? v.reduce(function (a, b) { return a + b; }, 0) / v.length : null;
    }
    function sum(arr) {
        var v = arr.filter(function (x) { return x !== null; });
        return v.length ? v.reduce(function (a, b) { return a + b; }, 0) : null;
    }

    /* ---------- 超限判定 / 单元格渲染 ---------- */
    function isHot(key, v) {
        var L = LIMITS[key];
        if (!L) return false;
        var n = num(v);
        if (n === null) return false;
        return L.dir === "lt" ? n < L.value : n > L.value;
    }

    // 生成 <td>，超标数值标红
    function cell(key, v, dec) {
        var s = fmt(v, dec);
        return isHot(key, v) ? '<td class="hot">' + s + "</td>" : "<td>" + s + "</td>";
    }

    /* ---------- 周期键 ---------- */
    // ISO 周（周一为起点），返回 2026-W41
    function isoWeekKey(ds) {
        var p = String(ds).split("/");
        var d = new Date(+p[0], +p[1] - 1, +p[2]);
        var t = new Date(d.getTime());
        var dayNr = (d.getDay() + 6) % 7;
        t.setDate(t.getDate() - dayNr + 3);
        var firstThu = new Date(t.getFullYear(), 0, 4);
        var fNr = (firstThu.getDay() + 6) % 7;
        firstThu.setDate(firstThu.getDate() - fNr + 3);
        var wk = 1 + Math.round((t - firstThu) / (7 * 86400000));
        return t.getFullYear() + "-W" + (wk < 10 ? "0" + wk : wk);
    }

    function periodKey(ds, period) {
        if (period === "week") return isoWeekKey(ds);
        if (period === "month") return String(ds).slice(0, 7);
        return null;
    }

    /* ---------- 聚合 ---------- */
    // 返回 [{key, count, pass, li, water, f, mag, metal, passRate}]；metal 为期间合计（吨）
    function aggRows(rows, period) {
        var map = {}, order = [];
        rows.forEach(function (r) {
            var k = periodKey(r["日期"], period);
            if (!map[k]) {
                map[k] = { key: k, count: 0, pass: 0, metal: 0, li: [], water: [], f: [], mag: [] };
                order.push(k);
            }
            var a = map[k];
            a.count++;
            if (isPass(r)) a.pass++;
            var mv = num(r["锂金属锂"]);
            if (mv !== null) a.metal += mv;
            ["li", "water", "f"].forEach(function (mk) {
                var v = num(r[METRICS[mk].field]);
                if (v !== null) a[mk].push(v);
            });
            var mg = num(r["磁性物质"]);
            if (mg !== null) a.mag.push(mg);
        });
        order.sort();
        return order.map(function (k) {
            var a = map[k];
            return {
                key: k, count: a.count, pass: a.pass, metal: a.metal,
                li: avg(a.li), water: avg(a.water), f: avg(a.f), mag: avg(a.mag),
                passRate: a.count ? a.pass / a.count * 100 : null
            };
        });
    }

    /* ---------- 加载 ---------- */
    function load() {
        var s = $("startDate").value, e = $("endDate").value;
        var qs = [];
        if (s) qs.push("start=" + encodeURIComponent(s));
        if (e) qs.push("end=" + encodeURIComponent(e));
        var url = "/api/assay/all" + (qs.length ? "?" + qs.join("&") : "");
        return fetch(url, { headers: { "Accept": "application/json" } })
            .then(function (r) { return r.json(); })
            .then(function (j) {
                if (j.code !== 0) throw new Error(j.msg || "加载失败");
                state.rows = (j.data && j.data.rows) || [];
                render();
            });
    }

    /* ---------- KPI（按所选区间的全部批次统计，不随周期变化） ---------- */
    function renderKpi() {
        var rows = state.rows;
        $("kpiCount").innerHTML = rows.length + "<small>批</small>";

        var li = avg(rows.map(function (r) { return num(r["碳酸锂含量"]); }));
        var water = avg(rows.map(function (r) { return num(r["水分"]); }));
        var metal = sum(rows.map(function (r) { return num(r["锂金属锂"]); }));
        var pass = rows.filter(isPass).length;

        $("kpiLi").innerHTML = li === null ? "-" : fmt(li, 2) + "<small>%</small>";
        $("kpiWater").innerHTML = water === null ? "-" : fmt(water, 3) + "<small>%</small>";
        $("kpiMetal").innerHTML = metal === null ? "-" : fmt(metal, 2) + "<small>吨</small>";
        var passRate = rows.length ? pass / rows.length * 100 : null;
        $("passFill").style.width = (passRate === null ? 0 : Math.min(passRate, 100)) + "%";
        $("passPct").innerText = passRate === null ? "-" : fmt(passRate, 0) + "%";
        $("passFoot").innerText = "合格 " + pass + " 批 · 总计 " + rows.length + " 批";
    }

    /* ---------- 趋势图 ---------- */
    function renderChart() {
        var m = METRICS[state.metric];
        var agg = state.period !== "day";
        var perName = state.period === "day" ? "按批次" : state.period === "week" ? "按周均值" : "按月均值";

        $("chartTitle").innerText = m.name + "趋势";
        $("chartSub").innerText = perName + " · 单位 " + (m.unit || "—");

        if (!state.chart) state.chart = echarts.init($("chart"), (window.echartsTheme || null));

        var cats, data, extra;
        if (agg) {
            var list = aggRows(state.rows, state.period);
            cats = list.map(function (x) { return x.key; });
            data = list.map(function (x) { return x[state.metric]; });
            extra = list.map(function (x) { return x.count; });
        } else {
            cats = state.rows.map(function (r) { return String(r["批次"] || r["日期"] || ""); });
            data = state.rows.map(function (r) { return num(r[m.field]); });
            extra = state.rows.map(function (r) { return r["日期"]; });
        }

        var isBar = state.type === "bar";
        var series = {
            name: m.name, type: isBar ? "bar" : "line",
            data: data, symbolSize: 5, connectNulls: false,
            itemStyle: { color: m.color, borderRadius: isBar ? [3, 3, 0, 0] : 0 },
            lineStyle: { color: m.color, width: 2 }
        };
        if (isBar) {
            series.barMaxWidth = 18;
        } else {
            series.smooth = true;
            series.areaStyle = { color: m.color, opacity: 0.06 };
        }

        state.chart.setOption({
            tooltip: {
                trigger: "axis",
                formatter: function (ps) {
                    var p = ps[0], i = p.dataIndex;
                    var tail = agg ? "（" + extra[i] + " 批）" : "（" + extra[i] + "）";
                    var val = (p.data === null || p.data === undefined ? "—" : p.data + (m.unit ? " " + m.unit : ""));
                    return p.axisValue + tail + "<br/>" + m.name + "：" + val;
                }
            },
            grid: { left: 12, right: 22, top: 24, bottom: 56, containLabel: true },
            xAxis: {
                type: "category", data: cats,
                axisLabel: { fontSize: 11, color: "#7d8794", interval: "auto", rotate: cats.length > 12 ? 40 : 0 },
                axisLine: { lineStyle: { color: "#e3e8ef" } }
            },
            yAxis: {
                type: "value", name: m.unit || "", scale: true,
                axisLabel: { fontSize: 11, color: "#7d8794" },
                splitLine: { lineStyle: { color: "#eef1f5" } }
            },
            series: [series],
            dataZoom: [{ type: "slider", show: cats.length > 14, height: 14, bottom: 6, start: 0, end: 100 }]
        }, true);
        state.chart.resize();
    }

    /* ---------- 表格 ---------- */
    function passPill(rate) {
        if (rate === null) return '<span class="pill na">—</span>';
        return '<span class="pill ' + (rate >= 95 ? "ok" : "bad") + '">' + fmt(rate, 1) + "%</span>";
    }

    function footHtml() {
        var rows = state.rows;
        var passRate = rows.length ? rows.filter(isPass).length / rows.length * 100 : null;
        var avgOf = function (k) { return avg(rows.map(function (r) { return num(r[METRICS[k].field]); })); };
        var avgMag = avg(rows.map(function (r) { return num(r["磁性物质"]); }));
        var metal = sum(rows.map(function (r) { return num(r["锂金属锂"]); }));
        return "<tr>"
            + "<td>合计</td>"
            + "<td>" + rows.length + " 批</td>"
            + cell("li", avgOf("li"), 2)
            + cell("water", avgOf("water"), 3)
            + cell("f", avgOf("f"), 0)
            + cell("mag", avgMag, 0)
            + "<td>" + fmt(metal, 3) + "</td>"
            + "<td>" + passPill(passRate) + "</td>"
            + "</tr>";
    }

    function renderTableDetail() {
        $("tableHead").innerHTML = "<tr>" + HEAD.map(function (h) { return "<th>" + h + "</th>"; }).join("") + "</tr>";

        if (!state.rows.length) {
            $("tableBody").innerHTML = '<tr class="table-empty"><td colspan="' + HEAD.length + '">暂无化验数据</td></tr>';
            $("tableFoot").innerHTML = "";
            return;
        }

        $("tableBody").innerHTML = state.rows.map(function (r) {
            var t = String(r["结果判定"] || "").trim();
            var verdict = !t ? '<span class="pill na">—</span>'
                : '<span class="pill ' + (isPass(r) ? "ok" : "bad") + '">' + t + "</span>";
            return "<tr>"
                + "<td>" + (r["日期"] == null ? "" : r["日期"]) + "</td>"
                + "<td>" + (r["批次"] == null ? "" : r["批次"]) + "</td>"
                + cell("li", r["碳酸锂含量"], 2)
                + cell("water", r["水分"], 3)
                + cell("f", r["氟含量"], 0)
                + cell("mag", r["磁性物质"], 0)
                + "<td>" + fmt(r["锂金属锂"], 3) + "</td>"
                + "<td>" + verdict + "</td>"
                + "</tr>";
        }).join("");

        $("tableFoot").innerHTML = footHtml();
    }

    function renderTableAgg() {
        var list = aggRows(state.rows, state.period);
        $("tableHead").innerHTML = "<tr>" + AGG_HEAD.map(function (h) { return "<th>" + h + "</th>"; }).join("") + "</tr>";

        if (!list.length) {
            $("tableBody").innerHTML = '<tr class="table-empty"><td colspan="' + AGG_HEAD.length + '">暂无化验数据</td></tr>';
            $("tableFoot").innerHTML = "";
            return;
        }

        $("tableBody").innerHTML = list.map(function (x) {
            return "<tr>"
                + "<td>" + x.key + "</td>"
                + "<td>" + x.count + "</td>"
                + cell("li", x.li, 2)
                + cell("water", x.water, 3)
                + cell("f", x.f, 0)
                + cell("mag", x.mag, 0)
                + "<td>" + fmt(x.metal, 3) + "</td>"
                + "<td>" + passPill(x.passRate) + "</td>"
                + "</tr>";
        }).join("");

        $("tableFoot").innerHTML = footHtml();
    }

    function renderTable() {
        if (state.period === "day") renderTableDetail();
        else renderTableAgg();
    }

    function render() {
        renderKpi();
        renderChart();
        renderTable();
    }

    /* ---------- 事件 ---------- */
    function setActive(ids, onId) {
        ids.forEach(function (id) {
            var b = $(id);
            if (b) b.classList.toggle("active", id === onId);
        });
    }

    function bindMetric(id, key) {
        var btn = $(id);
        if (!btn) return;
        btn.onclick = function () {
            state.metric = key;
            setActive(["btnLi", "btnWater", "btnF"], id);
            renderChart();
        };
    }

    function bindPeriod(id, key) {
        var btn = $(id);
        if (!btn) return;
        btn.onclick = function () {
            if (state.period === key) return;
            state.period = key;
            setActive(["btnDay", "btnWeek", "btnMonth"], id);
            renderChart();
            renderTable();
        };
    }

    function bindType(id, key) {
        var btn = $(id);
        if (!btn) return;
        btn.onclick = function () {
            if (state.type === key) return;
            state.type = key;
            setActive(["btnLine", "btnBar"], id);
            renderChart();
        };
    }

    function applyUrlState() {
        var q = new URLSearchParams(window.location.search);
        var cap = function (s) { return s.charAt(0).toUpperCase() + s.slice(1); };

        var mt = q.get("metric");
        if (mt && METRICS[mt]) {
            state.metric = mt;
            setActive(["btnLi", "btnWater", "btnF"], "btn" + cap(mt));
        }
        var pd = q.get("period");
        if (["day", "week", "month"].indexOf(pd) >= 0) {
            state.period = pd;
            setActive(["btnDay", "btnWeek", "btnMonth"], "btn" + cap(pd));
        }
        var tp = q.get("type");
        if (tp === "line" || tp === "bar") {
            state.type = tp;
            setActive(["btnLine", "btnBar"], "btn" + cap(tp));
        }
    }

    function init() {
        // 支持 ?metric=water&period=week&type=bar 直接进入对应视图（可分享/刷新保持）
        applyUrlState();

        // 默认日期范围：本月 1 号 → 今天（例如 12/10 时为 2026-12-01 ~ 2026-12-10）；URL 带 start/end 可覆盖
        var today = new Date();
        var monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
        var f = function (d) { return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
        var q = new URLSearchParams(window.location.search);
        if ($("startDate")) $("startDate").value = q.get("start") || f(monthStart);
        if ($("endDate")) $("endDate").value = q.get("end") || f(today);

        bindMetric("btnLi", "li");
        bindMetric("btnWater", "water");
        bindMetric("btnF", "f");
        bindPeriod("btnDay", "day");
        bindPeriod("btnWeek", "week");
        bindPeriod("btnMonth", "month");
        bindType("btnLine", "line");
        bindType("btnBar", "bar");

        $("btnSearch").onclick = function () { load().catch(showErr); };
        $("btnExport").onclick = function () {
            var qs = [];
            if ($("startDate").value) qs.push("start=" + encodeURIComponent($("startDate").value));
            if ($("endDate").value) qs.push("end=" + encodeURIComponent($("endDate").value));
            window.location.href = "/api/export/assay" + (qs.length ? "?" + qs.join("&") : "");
        };

        window.addEventListener("resize", function () { if (state.chart) state.chart.resize(); });

        load().catch(showErr);
    }

    function showErr(err) {
        console.error(err);
        if ($("tableBody")) {
            $("tableBody").innerHTML =
                '<tr class="table-empty"><td colspan="8">加载失败：' + (err && err.message ? err.message : err) + "</td></tr>";
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
