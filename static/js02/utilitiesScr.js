/* ============================================================
   水电汽耗页面脚本
   ------------------------------------------------------------
   数据口径：15 列均为累计表底读数（底数），0 = 未抄表。
   - 库里存原始底数；插值只在展示层做：
     两个有效底数之间的 0 按线性插值补齐
     → 日用量 = （当日有效底数 − 前日有效底数）× 电表倍率
   - 「表底读数」口径显示的是表上原始读数（未乘倍率），
     与人工抄表看到的数字一致；「当日用量」才是真正的 kWh。
   - 插值不影响合计（合计只取决于首尾真实底数）
   - 插值补录的单元格标黄加 *（td-est）
   ============================================================ */
let charts = { c1: null, c2: null };     // 两张趋势图实例

/* 用电分两组显示（曲线太密拆开），表格不拆分 */
const ELEC_GROUP_1 = ["60t高压电表1", "60t高压电表2", "30t高压电表", "车间总电表"];
const ELEC_GROUP_2 = ["沸腾床电表", "60t低压电表", "30t低压电表", "104总电表"];

/* 合计电量 = 车间总电表 + 60t高压1 + 60t高压2 + 30t高压 */
const ELEC_TOTAL_COLS = ["车间总电表", "60t高压电表1", "60t高压电表2", "30t高压电表"];

/* 合计汽量 = 车间总蒸汽 + 60t总蒸汽 + 30t总蒸汽 + 纯水蒸汽 */
const STEAM_TOTAL_COLS = ["车间总蒸汽", "60t总蒸汽", "30t总蒸汽", "纯水蒸汽"];

/* 合计用量 = 自来水 + 工业水 + 工业水表显用量（纯水外输/纯水表显是产出侧，不计入消耗合计） */
const WATER_TOTAL_COLS = ["自来水", "工业水", "工业水表显"];

/* 日量列：来自 data_103 的当日量（前端显示名「纯水外输」），不是表底读数
   → 不插值、不乘倍率；「表底读数」口径下不展示（没有读数可看）
   注：「工业水消耗」（data_103 日量）2026/12/04 起页面停用，改用 balance「工业水表显」读数差 */
const DAILY_COLS = new Set(["纯水产出", "蒸发冷凝水", "蒸发工作时长"]);

/* 蒸发冷凝水：来自 data_103 的当日量（3 班组相加），冷凝水 tab 主列 + 派生比值曲线的分母
   → 汽耗比 = (60t总蒸汽 + 30t总蒸汽) ÷ 蒸发冷凝水，量纲不同故走独立右轴 */
const COND_COL = "蒸发冷凝水";
const COND_NAME = "冷凝水汽耗比";       // 图例名
const COND_AXIS_NAME = "t/m³";        // 右轴单位（蒸汽量 t ÷ 冷凝水体积 m³）
const COND_DIGITS = 4;                  // 汽耗比保留小数位（量级 0.0x）
const COND_COLOR = "#7e57c2";           // 紫色虚线，与蒸发冷凝水实线区分

/* 冷凝水电耗比 = (60t高压1 + 60t高压2 + 30t高压) ÷ 蒸发冷凝水，单位 kWh/m³ */
const ELEC_RATIO_NAME = "冷凝水电耗比";  // 图例名
const ELEC_RATIO_AXIS_NAME = "kWh/m³";
const ELEC_RATIO_COLS = ["60t高压电表1", "60t高压电表2", "30t高压电表"];  // 分子三路高压（用量已乘倍率）
const ELEC_RATIO_COLOR = "#00838f";      // 青色点划线，与紫虚线/红点线区分

/* 蒸发工作时长：data_103 当日量（3 班组相加=当日总工时 h），冷凝水图派生曲线 */
const WORK_COL = "蒸发工作时长";
const WORK_NAME = "蒸发工作时长";       // 图例名
const WORK_COLOR = "#d9534f";           // 红色点线，与紫色虚线（冷凝水汽耗比）区分

/* 冷凝水 tab 表格里的两列派生比值（仅用量口径）：保留 4 位小数，不参与合计，页脚出「平均」 */
const ELEC_RATIO_FIELD = "__elecRatio";
const STEAM_RATIO_FIELD = "__steamRatio";
const COND_RATIO_COLS = [ELEC_RATIO_FIELD, STEAM_RATIO_FIELD];   // 表格列顺序：电耗比 → 汽耗比
const RATIO_LABELS = {
    [ELEC_RATIO_FIELD]: ELEC_RATIO_NAME,
    [STEAM_RATIO_FIELD]: COND_NAME
};
const isRatioField = f => f === ELEC_RATIO_FIELD || f === STEAM_RATIO_FIELD;

/* 吨锂X耗卡片标签（电/汽/水同一算法：区间合计用量 ÷ 区间碳酸锂仓库出库）
   注：用水 tab 的这张卡改为显示「制水率」，见 renderKpiCards */
const UNIT_NAMES = { elec: "吨锂电耗", steam: "吨锂汽耗", water: "吨锂水耗" };

const METRICS = {
    elec:  {
        name: "用电", unit: "kWh",
        cols: ["车间总电表", "60t高压电表1", "60t高压电表2", "30t高压电表", "沸腾床电表", "60t低压电表", "30t低压电表", "104总电表"],
        groups: [
            { title: "趋势 · 车间总表与高压", cols: ELEC_GROUP_1 },
            { title: "趋势 · 低压与沸腾床", cols: ELEC_GROUP_2 }
        ]
    },
    steam: {
        name: "蒸汽", unit: "t",
        cols: ["车间总蒸汽", "60t总蒸汽", "30t总蒸汽", "沸腾床蒸汽", "纯水蒸汽"],
        groups: [
            { title: "蒸汽趋势 · 60t/30t 总汽", cols: ["60t总蒸汽", "30t总蒸汽"] },
            { title: "蒸汽趋势 · 碳酸锂汽/沸腾床/纯水蒸汽", cols: ["车间总蒸汽", "沸腾床蒸汽", "纯水蒸汽"] }
        ]
    },
    water: {
        name: "用水", unit: "m³",
        cols: ["自来水", "工业水", "纯水产出", "纯水表显", "工业水表显"],
        groups: [
            { title: "用水趋势 · 自来水/工业水/工业水表显", cols: ["自来水", "工业水", "工业水表显"] },
            { title: "用水趋势 · 纯水外输/纯水表显", cols: ["纯水产出", "纯水表显"] }
        ]
    },
    cond: {
        name: "冷凝水", unit: "m³",
        cols: ["蒸发冷凝水"],
        // 拆成两张图：上=电耗比、下=汽耗比；两张都保留蒸发冷凝水（左轴）与蒸发工作时长（右轴）
        groups: [
            { title: "冷凝水趋势 · 电耗比", cols: ["蒸发冷凝水"], ratio: "elec" },
            { title: "冷凝水趋势 · 汽耗比", cols: ["蒸发冷凝水"], ratio: "steam" }
        ]
    }
};

/* 电表倍率：表上读数 × 倍率 = 实际电量（与后端 COL_RATIO 保持一致） */
const RATIO = {
    "车间总电表": 4000, "60t高压电表1": 4000, "60t高压电表2": 4000,
    "30t高压电表": 100,
    "沸腾床电表": 1, "60t低压电表": 1, "30t低压电表": 1, "104总电表": 1
};

/* 表格/图例里的短名（右侧表格栏较窄，长列名会挤爆）
   注：车间总蒸汽展示为「碳酸锂汽」= 车间总蒸汽 − 沸腾床蒸汽（派生列，见 cellVal） */
const LABELS = {
    "车间总电表": "车间总表", "60t高压电表1": "60t高压1", "60t高压电表2": "60t高压2",
    "30t高压电表": "30t高压", "沸腾床电表": "沸腾床", "60t低压电表": "60t低压",
    "30t低压电表": "30t低压", "104总电表": "104总表",
    "车间总蒸汽": "碳酸锂汽", "60t总蒸汽": "60t总汽", "30t总蒸汽": "30t总汽",
    "沸腾床蒸汽": "沸腾床", "自来水": "自来水", "工业水": "工业水",
    "纯水产出": "纯水外输", "纯水表显": "纯水表显", "工业水表显": "工业水表显"
};
/* 派生列的表头悬停说明 */
const DERIVED_TIP = {
    "__total": "合计电量 = 车间总电表 + 60t高压1 + 60t高压2 + 30t高压",
    "车间总蒸汽": "碳酸锂汽 = 车间总蒸汽 − 沸腾床蒸汽",
    "纯水产出": "纯水外输：当日量（data_103 三个班组相加），不是表底读数；对应表底读数见「纯水表显」",
    "纯水表显": "纯水表显：纯水表的表底读数（倍率 ×1），用量 = 读数差；与「纯水外输」当日量口径不同",
    "工业水表显": "工业水表显：工业水表的表底读数（倍率 ×1），用量 = 读数差（2026/12/04 起替代 data_103「工业水消耗」日量口径）",
    [ELEC_RATIO_FIELD]: "冷凝水电耗比 = (60t高压1 + 60t高压2 + 30t高压) ÷ 蒸发冷凝水，保留 4 位小数",
    [STEAM_RATIO_FIELD]: "冷凝水汽耗比 = (60t总汽 + 30t总汽) ÷ 蒸发冷凝水，保留 4 位小数"
};
const labelOf = c => RATIO_LABELS[c] || LABELS[c] || c;
const ratioOf = c => RATIO[c] || 1;

let rawAllData = [];
let EFF = {}, USAGE = {}, EST = {};      // 全量序列（按原始索引），插值/用量预计算
let currentKey = "elec";
let granularity = "day";
let mode = "usage";                       // usage=当日用量 | reading=表底读数
let chartType = "line";
let viewRows = [];                        // 当前视图行：日=[{日期,_idx}]；月=[{日期,_lastIdx,usage:{col:sum}}]
let sortState = { field: null, asc: false };

const CHART_COLORS = ["#2b579a", "#1d9e75", "#e0a030", "#d9534f", "#7e57c2", "#00838f", "#c2185b", "#6d4c41"];

function getLastDayOfPrevMonth() {
    const d = new Date();
    d.setDate(1);
    d.setDate(0);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function getTodayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/* ===== 底数插值 + 日用量预计算（全量序列上做，保证跨筛选边界的缺口也能补齐） ===== */
function computeDerived() {
    EFF = {}; USAGE = {}; EST = {};
    // 蒸发冷凝水：data_103 当日量，不插值不乘倍率（与纯水外输同款）
    EFF[COND_COL] = rawAllData.map(() => null);
    EST[COND_COL] = rawAllData.map(() => false);
    USAGE[COND_COL] = rawAllData.map(r => Number(r[COND_COL] || 0));
    // 蒸发工作时长：data_103 当日量（h），不插值不乘倍率
    EFF[WORK_COL] = rawAllData.map(() => null);
    EST[WORK_COL] = rawAllData.map(() => false);
    USAGE[WORK_COL] = rawAllData.map(r => Number(r[WORK_COL] || 0));
    for (const k of Object.keys(METRICS)) {
        METRICS[k].cols.forEach(col => {
            if (DAILY_COLS.has(col)) {
                // 日量列：库里已是当日合计，没有底数可插值，也不乘倍率
                EFF[col] = rawAllData.map(() => null);
                EST[col] = rawAllData.map(() => false);
                USAGE[col] = rawAllData.map(r => Number(r[col] || 0));
                return;
            }
            const raw = rawAllData.map(r => Number(r[col] || 0));
            const eff = raw.slice(), est = raw.map(() => false);
            const first = raw.findIndex(v => v > 0);
            if (first >= 0) {
                let last = first;
                for (let i = first + 1; i < raw.length; i++) {
                    if (raw[i] > 0) {
                        if (i - last > 1) {
                            const step = (raw[i] - raw[last]) / (i - last);
                            for (let j = last + 1; j < i; j++) { eff[j] = raw[last] + step * (j - last); est[j] = true; }
                        }
                        last = i;
                    }
                }
            }
            const ratio = ratioOf(col);
            const usage = eff.map((v, i) => {
                if (v === 0) return 0;               // 未启用段：用量 0
                if (i === 0 || eff[i - 1] === 0) return null;  // 首个有效底数日：无前值
                return (v - eff[i - 1]) * ratio;     // 读数差 × 倍率 = 实际用量
            });
            EFF[col] = eff; EST[col] = est; USAGE[col] = usage;
        });
    }
}

/* ===== 数据加载 ===== */
async function loadData() {
    try {
        rawAllData = await request.get("/api/utilities/all");
        computeDerived();
        document.getElementById("startDate").value = getLastDayOfPrevMonth();
        document.getElementById("endDate").value = getTodayStr();
        render();
    } catch (err) {
        console.error("加载数据异常", err);
        alert("无法获取后端数据，请确认Flask服务已启动，接口地址正确");
    }
}

function parseDateStr(s) { return new Date(String(s).replace(/\//g, "-")); }

function filterByDate(list, startStr, endStr) {
    if (!startStr && !endStr) return list.map((r, i) => [r, i]);
    const out = [];
    list.forEach((r, i) => {
        const d = parseDateStr(r["日期"]);
        let ok = true;
        if (startStr) ok = ok && (d >= new Date(startStr));
        if (endStr) ok = ok && (d <= new Date(endStr));
        if (ok) out.push([r, i]);
    });
    return out;
}

/* ===== 视图构建：日 / 周 / 月 ===== */
/* 周划分规则：自然周，周一为一周起点（周一~周日）；
   筛选范围不从周一开始时，首桶为「范围起点 ~ 该周周日」的不完整周；
   桶标签 = 该桶实际首尾日期，如 11/24~11/30 */
function weekKey(dstr) {
    const d = parseDateStr(dstr);
    const off = (d.getDay() + 6) % 7;   // 周一=0 ... 周日=6
    d.setDate(d.getDate() - off);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function buildView() {
    const sDate = document.getElementById("startDate").value;
    const eDate = document.getElementById("endDate").value;
    // _waterOnly：只有 data_103 日量记录（纯水/冷凝水）、balance 尚未抄表的日期，在用水/冷凝水 tab 显示
    const pairs = filterByDate(rawAllData, sDate, eDate)
        .filter(([r]) => currentKey === "water" || currentKey === "cond" || !r["_waterOnly"]);

    if (granularity === "day") {
        viewRows = pairs.map(([r, i]) => ({ 日期: r["日期"], _idx: i }));
        return;
    }
    // 周/月聚合：用量按桶累加；底数取桶内最后一个有效底数
    const cols = METRICS[currentKey].cols.slice();
    // 冷凝水图需要聚合：汽耗比分子（60t总汽 + 30t总汽）、电耗比分子（三路高压）、蒸发工作时长
    if (currentKey === "cond") cols.push("60t总蒸汽", "30t总蒸汽", WORK_COL, ...ELEC_RATIO_COLS);
    const agg = [];
    const map = {};
    pairs.forEach(([r, i]) => {
        const m = granularity === "month" ? r["日期"].substring(0, 7) : weekKey(r["日期"]);
        if (!map[m]) { map[m] = { 日期: m, _first: r["日期"], _last: r["日期"], _lastIdx: i, usage: {} }; agg.push(map[m]); }
        const g = map[m];
        g._last = r["日期"];
        if (i > g._lastIdx) g._lastIdx = i;
        cols.forEach(c => {
            const v = USAGE[c][i];
            if (v !== null) g.usage[c] = (g.usage[c] || 0) + v;
        });
    });
    if (granularity === "week") {
        agg.forEach(g => {
            g["日期"] = g._first.replace(/^\d{4}\//, "") + "~" + g._last.replace(/^\d{4}\//, "");
            delete g._first;
            delete g._last;
        });
    }
    viewRows = agg;
}

/* ===== 单元格取值 ===== */
/* 当前口径下要展示的列：日量列在「表底读数」口径下没有意义，不显示 */
function visibleCols() {
    const cols = METRICS[currentKey].cols.slice();
    // 冷凝水 tab（用量口径）：先补「蒸发工作时长」（合计口径），再追加两条派生比值（4 位小数、平均口径）
    // 底数口径下分母（蒸发冷凝水）与工时无意义，不追加
    if (currentKey === "cond" && mode === "usage") {
        cols.push(WORK_COL);
        cols.push(...COND_RATIO_COLS);
    }
    return mode === "usage" ? cols : cols.filter(c => !DAILY_COLS.has(c));
}
function cellValRaw(col, row) {
    if (DAILY_COLS.has(col) && mode !== "usage") return null;   // 日量列无表底读数
    if (granularity !== "day") {
        return mode === "usage" ? (row.usage[col] !== undefined ? row.usage[col] : null) : EFF[col][row._lastIdx];
    }
    return mode === "usage" ? USAGE[col][row._idx] : EFF[col][row._idx];
}
/* 碳酸锂汽（派生）：车间总蒸汽 − 沸腾床蒸汽（读数口径相减、用量口径相减，二者等价） */
function cellVal(col, row) {
    const v = cellValRaw(col, row);
    if (col === "车间总蒸汽") {
        if (v === null) return null;
        const fb = cellValRaw("沸腾床蒸汽", row);
        return fb === null ? null : v - fb;
    }
    return v;
}
function cellEst(col, row) {
    if (isRatioField(col)) return false;   // 派生比值列无插值标记
    // 插值补录日：读数口径（该日读数是补的）与用量口径（用量是分摊的）都要标
    if (granularity !== "day") return false;
    if (col === "车间总蒸汽") return EST[col][row._idx] || EST["沸腾床蒸汽"][row._idx];
    return EST[col][row._idx];
}

/* ===== 冷凝水派生比值（表格 / 图表 / KPI 共用口径） =====
   分母（蒸发冷凝水）为 0 时取 0；任一分子缺数返回 null（该日不显示/不参与平均） */
function calcSteamRatio(row) {
    const cond = cellValRaw(COND_COL, row);
    const s60 = cellValRaw("60t总蒸汽", row);
    const s30 = cellValRaw("30t总蒸汽", row);
    if (cond === null || s60 === null || s30 === null) return null;
    const num = (s60 || 0) + (s30 || 0);
    return cond > 0 ? num / cond : 0;
}
function calcElecRatio(row) {
    const cond = cellValRaw(COND_COL, row);
    const e1 = cellValRaw(ELEC_RATIO_COLS[0], row);
    const e2 = cellValRaw(ELEC_RATIO_COLS[1], row);
    const e3 = cellValRaw(ELEC_RATIO_COLS[2], row);
    if (cond === null || e1 === null || e2 === null || e3 === null) return null;
    const num = (e1 || 0) + (e2 || 0) + (e3 || 0);
    return cond > 0 ? num / cond : 0;
}
function calcRatio(field, row) {
    if (field === ELEC_RATIO_FIELD) return calcElecRatio(row);
    if (field === STEAM_RATIO_FIELD) return calcSteamRatio(row);
    return null;
}

/* ===== KPI 卡片 ===== */
function renderKpiCards() {
    const $ = id => document.getElementById(id);
    const m = METRICS[currentKey];
    const fmt = v => Number(v || 0).toFixed(2);
    const isElec = currentKey === "elec";
    const isSteam = currentKey === "steam";
    const isCond = currentKey === "cond";
    // 用电=合计电量口径；蒸汽=合计汽量口径；用水=三路消耗相加（纯水外输是产出，不计入）
    const totalCols = isElec ? ELEC_TOTAL_COLS : (isSteam ? STEAM_TOTAL_COLS : (currentKey === "water" ? WATER_TOTAL_COLS : m.cols));
    $("kpiRange").innerText = `${$("startDate").value} ~ ${$("endDate").value}`;
    $("curMetricName").innerText = m.name;
    $("kpiSumUnit").innerText = m.unit;
    $("kpiLastUnit").innerText = m.unit;

    const isUsage = mode === "usage";
    $("kpiSumLabel").innerText = isUsage ? (isElec ? "合计电量" : (isSteam ? "合计汽量" : (isCond ? "合计冷凝水" : "合计用量"))) : "最新读数合计（仅参考）";
    $("kpiSumLabel").title = isElec
        ? "合计电量 = 车间总电表 + 60t高压1 + 60t高压2 + 30t高压"
        : (isSteam
            ? "合计汽量 = 车间总蒸汽 + 60t总蒸汽 + 30t总蒸汽 + 纯水蒸汽"
            : (isCond
                ? "合计冷凝水 = 区间蒸发冷凝水累加（data_103 当日量）"
                : "合计用量 = 自来水 + 工业水 + 工业水表显用量"));

    if (viewRows.length === 0) {
        $("kpiSumValue").innerText = "0.00";
        $("kpiLastValue").innerText = "-";
        $("kpiUnitCard").style.display = "block";
        $("kpiUnitMainRow").style.display = "";
        $("kpiUnitInlineRow").style.display = "none";
        $("kpiUnitCondRow").style.display = "none";
        const isWater = currentKey === "water";
        $("kpiUnitLabel").innerText = isCond ? "冷凝水 汽耗比 / 电耗比" : (isWater ? "合计制水 / 制水率" : UNIT_NAMES[currentKey]);
        $("kpiUnitSmall").innerText = isCond ? COND_AXIS_NAME : (isWater ? "m³" : m.unit + "/t");
        $("kpiUnitValue").innerText = "-";
        if (isCond) {
            $("kpiSteamRatio").innerText = "-";
            $("kpiElecRatio").innerText = "-";
            $("kpiUnitMainRow").style.display = "none";
            $("kpiUnitCondRow").style.display = "";
        }
        return;
    }

    // 合计（用量口径：区间内逐日累加；底数口径：最后一行的读数合计）
    // 注意用 cellValRaw（原始表值）：合计汽量中的"车间总蒸汽"是原表，不扣沸腾床
    let total = 0;
    if (isUsage) {
        viewRows.forEach(row => totalCols.forEach(c => { const v = cellValRaw(c, row); if (v !== null) total += v; }));
    } else {
        const last = viewRows[viewRows.length - 1];
        totalCols.forEach(c => { const v = cellVal(c, last); if (v !== null) total += v; });
    }
    $("kpiSumValue").innerText = fmt(total);

    // 最近一日 / 最后一条
    const lastRow = viewRows[viewRows.length - 1];
    let lastTotal = 0;
    totalCols.forEach(c => { const v = cellValRaw(c, lastRow); if (v !== null) lastTotal += v; });
    $("kpiLastLabel").innerText = isUsage
        ? (granularity === "day" ? `最近一日（${lastRow.日期}）` : `${lastRow.日期} 用量`)
        : (granularity === "day" ? `最近一日（${lastRow.日期}）` : `${lastRow.日期} 底数`);
    $("kpiLastValue").innerText = fmt(lastTotal);

    // 第 4 张卡：用水 tab = 横排一行「合计：xx m³、制水率：xx %」；电/汽 = 吨锂X耗（单行）
    $("kpiUnitCard").style.display = "block";
    $("kpiUnitMainRow").style.display = "";    // 默认行（电/汽）
    $("kpiUnitInlineRow").style.display = "none"; // 横排行（仅用水 tab）
    $("kpiUnitCondRow").style.display = "none";   // 横排行（仅冷凝水 tab）
    if (currentKey === "water") {
        // 制水率分子分母统一用 balance 表显读数差：纯水表显 ÷ 工业水表显
        $("kpiUnitLabel").innerText = "合计制水 / 制水率";
        $("kpiUnitCard").title = "合计 = 区间纯水表显用量；制水率 = 区间纯水表显用量 ÷ 区间工业水表显用量";
        let pure = 0, ind = 0;
        filterByDate(rawAllData, $("startDate").value, $("endDate").value).forEach(([r, i]) => {
            pure += USAGE["纯水表显"][i] || 0;
            ind += USAGE["工业水表显"][i] || 0;
        });
        $("kpiUnitMainRow").style.display = "none";
        $("kpiUnitInlineRow").style.display = "";
        $("kpiSumWater").innerText = fmt(pure);
        $("kpiRateWater").innerText = ind > 0 ? (pure / ind * 100).toFixed(1) : "-";
        return;
    }

    if (isCond) {
        // 汽耗比 = 区间(60t总汽+30t总汽)合计 ÷ 区间冷凝水合计；电耗比 = 区间三路高压电量合计 ÷ 区间冷凝水合计
        $("kpiUnitLabel").innerText = "冷凝水 汽耗比 / 电耗比";
        $("kpiUnitCard").title = "汽耗比 = 区间(60t总汽+30t总汽) ÷ 区间冷凝水；电耗比 = 区间(60t高压1+60t高压2+30t高压) ÷ 区间冷凝水";
        const sDate = $("startDate").value, eDate = $("endDate").value;
        let condSum = 0, steamSum = 0, elecSum = 0;
        filterByDate(rawAllData, sDate, eDate).forEach(([r, i]) => {
            condSum += USAGE[COND_COL][i] || 0;
            steamSum += (USAGE["60t总蒸汽"][i] || 0) + (USAGE["30t总蒸汽"][i] || 0);
            ELEC_RATIO_COLS.forEach(c => { elecSum += USAGE[c][i] || 0; });
        });
        $("kpiSteamRatio").innerText = condSum > 0 ? (steamSum / condSum).toFixed(COND_DIGITS) : "-";
        $("kpiElecRatio").innerText = condSum > 0 ? (elecSum / condSum).toFixed(2) : "-";
        $("kpiUnitMainRow").style.display = "none";
        $("kpiUnitCondRow").style.display = "";
        return;
    }

    // 吨锂X耗（电/汽同算法）：区间合计用量 ÷ 区间碳酸锂仓库出库（data_103 三班相加）
    // 分子与 KPI 合计同口径：用电=合计电量、汽=合计汽量（原表总汽，含沸腾床）
    $("kpiUnitLabel").innerText = UNIT_NAMES[currentKey];
    $("kpiUnitSmall").innerText = m.unit + "/t";
    $("kpiUnitCard").title = `区间${$("kpiSumLabel").innerText} ÷ 区间碳酸锂仓库出库`;
    {
        const sDate = $("startDate").value, eDate = $("endDate").value;
        let utilSum = 0, outSum = 0;
        filterByDate(rawAllData, sDate, eDate).forEach(([r, i]) => {
            totalCols.forEach(c => {
                const v = USAGE[c][i];
                if (v !== null) utilSum += v;
            });
            outSum += Number(r["碳酸锂出库"] || 0);
        });
        $("kpiUnitValue").innerText = outSum > 0 ? fmt(utilSum / outSum) : "-";
    }
}

/* ===== 图表（用电拆两组，蒸汽/水一张图） ===== */
function renderChart() {
    const m = METRICS[currentKey];
    const xData = viewRows.map(r => r["日期"]);
    const modeText = mode === "usage" ? "当日用量" : "表底读数";

    document.getElementById("chartCol").classList.toggle("single", m.groups.length < 2);

    m.groups.forEach((g, gi) => {
        const idx = gi + 1;
        const chart = charts["c" + idx];
        const panel = document.getElementById("chartPanel" + idx);
        const shown = !!g;
        panel.style.display = shown ? "" : "none";
        if (!shown || !chart) return;

        // 表底读数口径下日量列无意义，不画
        const cols = mode === "usage" ? g.cols : g.cols.filter(c => !DAILY_COLS.has(c));

        // 短名 → 全名（tooltip 里显示完整表名）；纯水产出前端显示为「纯水外输」，tooltip 同步
        const FULL = {};
        cols.forEach(c => FULL[labelOf(c)] = (c === "纯水产出" ? "纯水外输" : c));

        const ratioCols = cols.filter(c => ratioOf(c) !== 1);
        const ratioText = ratioCols.length ? "（已乘倍率：" + ratioCols.map(c => labelOf(c) + "×" + ratioOf(c)).join("、") + "）" : "";

        const seriesList = cols.map(col => {
            const colorIdx = m.cols.indexOf(col);   // 全局配色：同一块表在任何图里颜色一致
            const ser = {
                name: labelOf(col),
                type: chartType,
                data: viewRows.map(r => { const v = cellVal(col, r); return v === null ? null : Math.round(v * 100) / 100; }),
                itemStyle: { color: CHART_COLORS[colorIdx % CHART_COLORS.length] }
            };
            if (chartType === "line") { ser.smooth = true; ser.connectNulls = false; ser.areaStyle = { opacity: 0.12 }; }
            return ser;
        });

        // 冷凝水 · 第二张图（汽耗比）：派生曲线「冷凝水汽耗比」= (60t总汽 + 30t总汽) ÷ 蒸发冷凝水，走独立右轴
        // 表底读数口径下分母无意义，不画；周/月粒度下分子分母都已按桶累加，比值=桶内总量之比
        let showCond = false;
        if (gi === 1 && currentKey === "cond" && g.ratio === "steam" && mode === "usage" && !rawAllData.every(r => !r[COND_COL])) {
            showCond = true;
            FULL[COND_NAME] = COND_NAME;
            seriesList.push({
                name: COND_NAME,
                type: "line",
                yAxisIndex: 1,
                smooth: true,
                connectNulls: false,
                symbolSize: 5,
                lineStyle: { color: COND_COLOR, width: 2, type: "dashed" },
                itemStyle: { color: COND_COLOR },
                data: viewRows.map(r => {
                    const v = calcSteamRatio(r);
                    return v === null ? null : Math.round(v * 10000) / 10000;
                })
            });
        }

        // 冷凝水 · 第一张图（电耗比）：派生曲线「冷凝水电耗比」= (60t高压1 + 60t高压2 + 30t高压) ÷ 蒸发冷凝水
        // 三路高压读数差已乘倍率得实际电量；与工时量级接近，共用右轴
        let showElecRatio = false;
        if (gi === 0 && currentKey === "cond" && g.ratio === "elec" && mode === "usage" && !rawAllData.every(r => !r[COND_COL])) {
            showElecRatio = true;
            FULL[ELEC_RATIO_NAME] = ELEC_RATIO_NAME;
            seriesList.push({
                name: ELEC_RATIO_NAME,
                type: "line",
                yAxisIndex: 1,
                smooth: true,
                connectNulls: false,
                symbolSize: 5,
                lineStyle: { color: ELEC_RATIO_COLOR, width: 2, type: "dashdot" },
                itemStyle: { color: ELEC_RATIO_COLOR },
                data: viewRows.map(r => {
                    const v = calcElecRatio(r);
                    return v === null ? null : Math.round(v * 10000) / 10000;
                })
            });
        }

        // 冷凝水 · 两张图都保留派生曲线「蒸发工作时长」= data_103 当日量（3 班组相加，h）
        // 电耗比图：工时与电耗比共用右轴1；汽耗比图：工时单独走右轴2（量级与汽耗比不同）
        // 表底读数口径下不画
        let showWork = false;
        if (currentKey === "cond" && mode === "usage" && !rawAllData.every(r => !r[WORK_COL])) {
            showWork = true;
            FULL[WORK_NAME] = WORK_NAME;
            seriesList.push({
                name: WORK_NAME,
                type: "line",
                yAxisIndex: showElecRatio ? 1 : 2,
                smooth: true,
                connectNulls: false,
                symbolSize: 5,
                lineStyle: { color: WORK_COLOR, width: 2, type: "dotted" },
                itemStyle: { color: WORK_COLOR },
                data: viewRows.map(r => {
                    const h = cellValRaw(WORK_COL, r);   // 当日蒸发工作时长（h）
                    return h === null ? null : Math.round(h * 10) / 10;
                })
            });
        }

        document.getElementById("chartTitle" + idx).innerText = g.title;
        document.getElementById("chartSub" + idx).innerText =
            (granularity === "month" ? "按月" : (granularity === "week" ? "按周" : "按日")) + " · " + modeText +
            (mode === "usage" ? " · 单位 " + m.unit : " · 表上读数（未乘倍率）") + ratioText +
            (showCond ? " · 紫虚线=汽耗比(右轴1 " + COND_AXIS_NAME + ")" : "") +
            (showElecRatio ? " · 青点划线=电耗比(右轴1 " + ELEC_RATIO_AXIS_NAME + ")" : "") +
            (showWork ? " · 红点线=工时(右轴" + (showElecRatio ? "1" : "2") + " h)" : "");

        const option = {
            tooltip: {
                trigger: "axis",
                formatter: (params) => {
                    if (!params || !params.length) return "";
                    let html = params[0].axisValue + "<br/>";
                    params.forEach(p => {
                        const v = p.value;
                        const isCond = p.seriesName === COND_NAME;
                        const isElecRatio = p.seriesName === ELEC_RATIO_NAME;
                        const isWork = p.seriesName === WORK_NAME;
                        const unitTxt = isCond ? " " + COND_AXIS_NAME : (isElecRatio ? " " + ELEC_RATIO_AXIS_NAME : (isWork ? " h" : (mode === "usage" ? " " + m.unit : "")));
                        const digits = isCond ? COND_DIGITS : (isElecRatio ? COND_DIGITS : (isWork ? 1 : 2));
                        const txt = (v === null || v === undefined) ? "—" : Number(v).toFixed(digits) + unitTxt;
                        html += `${p.marker}${FULL[p.seriesName] || p.seriesName}：${txt}<br/>`;
                    });
                    if (mode === "usage") {
                        html += `<span style="color:#9aa3b0;font-size:12px;">0 = 未抄表/未录入，漏抄底数已按前后插值均摊（标*处）</span>`;
                    }
                    return html;
                }
            },
            legend: { show: true, top: 0, type: "scroll" },
            xAxis: { type: "category", data: xData, boundaryGap: chartType !== "line", axisLabel: { fontSize: 11 } },
            // 每张图最多一根比值曲线：轴0 左=冷凝水 m³，轴1 右=本图比值，轴2 右=工时（仅当与比值不同轴）
            yAxis: (showCond || showElecRatio || showWork) ? [
                // 轴0 左：主列（冷凝水 m³）
                { type: "value", name: mode === "usage" ? m.unit : "表读数", splitLine: { lineStyle: { color: "#eef1f5" } } },
                // 轴1 右：本图比值（汽耗比 t/m³ 或 电耗比 kWh/m³）
                ...((showCond || showElecRatio) ? [{
                    type: "value",
                    name: showCond ? COND_AXIS_NAME : (showElecRatio && showWork ? ELEC_RATIO_AXIS_NAME + " · h" : ELEC_RATIO_AXIS_NAME),
                    position: "right", offset: 0,
                    splitLine: { show: false },
                    axisLabel: { color: showCond ? COND_COLOR : ELEC_RATIO_COLOR },
                    nameTextStyle: { color: showCond ? COND_COLOR : ELEC_RATIO_COLOR }
                }] : []),
                // 轴2 右：工时——电耗比图与电耗比共轴（yAxisIndex 1），无需此轴；汽耗比图工时量级不同，单独一轴
                ...((showWork && showCond) ? [{
                    type: "value", name: "h", position: "right", offset: 52,
                    splitLine: { show: false }, axisLabel: { color: WORK_COLOR }, nameTextStyle: { color: WORK_COLOR }
                }] : [])
            ] : { type: "value", name: mode === "usage" ? m.unit : "表读数", splitLine: { lineStyle: { color: "#eef1f5" } } },
            dataZoom: [{ type: "slider", show: true, height: 16, bottom: 6, start: 0, end: 100 }],
            series: seriesList,
            grid: { left: 10, right: (showWork && showCond) ? 88 : ((showCond || showElecRatio || showWork) ? 42 : 20), top: 28, bottom: 42, containLabel: true }
        };
        chart.setOption(option, true);
    });

    // 单图指标（蒸汽/用水）：把多出来的图面板隐藏，否则从用电切过来会留一个空面板
    [1, 2].forEach(idx => {
        if (idx > m.groups.length) {
            const p = document.getElementById("chartPanel" + idx);
            if (p) p.style.display = "none";
        }
    });

    resizeCharts();
}

/* 统一 resize（隐藏的面板跳过，避免 echarts 警告） */
function resizeCharts() {
    [["c1", "chartPanel1"], ["c2", "chartPanel2"]].forEach(([key, pid]) => {
        const p = document.getElementById(pid);
        if (charts[key] && p && p.style.display !== "none") charts[key].resize();
    });
}

/* ===== 合计列（派生列，仅用量口径）：用电=固定4表相加；蒸汽/水=表内单行各列累加 ===== */
const TOTAL_FIELD = "__total";
const TOTAL_LABELS = { elec: "合计电量", steam: "合计汽量", water: "合计用量", cond: "合计冷凝水" };
const TOTAL_TIPS = {
    elec: "合计电量 = 车间总电表 + 60t高压1 + 60t高压2 + 30t高压",
    steam: "合计汽量 = 碳酸锂汽 + 60t总汽 + 30t总汽 + 沸腾床 + 纯水蒸汽（等于 车间总蒸汽 + 60t总汽 + 30t总汽 + 纯水蒸汽）",
    water: "合计用量 = 自来水 + 工业水 + 工业水表显用量",
    cond: "合计冷凝水 = 区间蒸发冷凝水累加（data_103 当日量）"
};
function totalColsOf() {
    if (currentKey === "elec") return ELEC_TOTAL_COLS;   // 用电只加 4 块高压/总表
    if (currentKey === "water") return WATER_TOTAL_COLS; // 用水三路相加（纯水外输是产出，不计入）
    return METRICS[currentKey].cols;                     // 蒸汽：表内逐列累加
}
function hasTotalCol() { return mode === "usage"; }
function totalVal(row) {
    let s = 0, any = false;
    totalColsOf().forEach(c => {
        const v = cellVal(c, row);
        if (v !== null) { s += v; any = true; }
    });
    return any ? s : null;
}
function cellValEx(field, row) {
    if (field === TOTAL_FIELD) return totalVal(row);
    if (isRatioField(field)) return calcRatio(field, row);
    return cellVal(field, row);
}

/* ===== 表格 ===== */
function renderTableHeader() {
    const cols = visibleCols();
    const headDom = document.getElementById("tableHead");
    document.getElementById("dataTable").dataset.cols = cols.length + 1 + (hasTotalCol() ? 1 : 0);
    let html = `<tr><th data-field="日期" data-sortable="1">日期<span class="sort">↕</span></th>`;
    cols.forEach(c => {
        const tip = DERIVED_TIP[c] || (ratioOf(c) === 1 ? c : `${c} · 倍率 ×${ratioOf(c)}`);
        html += `<th data-field="${c}" data-sortable="1" title="${tip}">${labelOf(c)}<span class="sort">↕</span></th>`;
    });
    if (hasTotalCol()) {
        html += `<th data-field="${TOTAL_FIELD}" data-sortable="1" title="${TOTAL_TIPS[currentKey]}">${TOTAL_LABELS[currentKey]}<span class="sort">↕</span></th>`;
    }
    html += "</tr>";
    headDom.innerHTML = html;

    headDom.querySelectorAll("th[data-sortable]").forEach(th => {
        th.onclick = () => {
            const field = th.dataset.field;
            if (sortState.field === field) sortState.asc = !sortState.asc;
            else sortState = { field, asc: field === "日期" };
            renderTable();
        };
    });
}

function renderTable() {
    const cols = visibleCols();
    const tb = document.getElementById("tableBody");
    const tf = document.getElementById("tableFoot");

    // 排序箭头
    document.querySelectorAll("#tableHead th").forEach(th => {
        const s = th.querySelector(".sort");
        if (!s) return;
        s.textContent = th.dataset.field === sortState.field ? (sortState.asc ? "↑" : "↓") : "↕";
    });

    if (viewRows.length === 0) {
        tb.innerHTML = `<tr class="table-empty"><td colspan="${cols.length + 1 + (hasTotalCol() ? 1 : 0)}">该日期范围内暂无数据</td></tr>`;
        tf.innerHTML = "";
        return;
    }

    // 排序副本
    let list = [...viewRows];
    if (sortState.field) {
        const f = sortState.field;
        list.sort((a, b) => {
            let cmp;
            if (f === "日期") cmp = String(a["日期"]).localeCompare(String(b["日期"]));
            else {
                const va = cellValEx(f, a), vb = cellValEx(f, b);
                cmp = (va === null ? -Infinity : va) - (vb === null ? -Infinity : vb);
            }
            return sortState.asc ? cmp : -cmp;
        });
    }

    const fmtV = (v, field) => (v === null || v === undefined) ? "—" : Number(v).toFixed(isRatioField(field) ? 4 : 2);
    const withTotal = hasTotalCol();
    let body = "";
    list.forEach(row => {
        body += `<tr><td>${row["日期"]}</td>`;
        cols.forEach(c => {
            const v = cellValEx(c, row);
            const cls = cellEst(c, row) ? "td-est" : (v === 0 ? "td-zero" : "");
            body += `<td class="${cls}">${fmtV(v, c)}${cls === "td-est" ? "<sup>*</sup>" : ""}</td>`;
        });
        if (withTotal) body += `<td class="td-total">${fmtV(totalVal(row))}</td>`;
        body += "</tr>";
    });
    tb.innerHTML = body;

    // 吸底行：用量口径下，冷凝水 tab 的比值列取「平均」（不合计，保留 4 位），其余列（含蒸发工作时长）照常合计；底数口径不合计
    // 颜色区分：合计=黑、平均=紫，仅在冷凝水 tab（同时出现两类值）时着色
    const hasRatioCol = cols.some(isRatioField);
    let foot = "<tr>";
    if (mode === "usage") {
        foot += hasRatioCol
            ? `<td title="黑色=合计，紫色=平均"><span class="foot-sum">合计</span>/<span class="foot-avg">平均</span></td>`
            : `<td>合计</td>`;
        cols.forEach(c => {
            if (isRatioField(c)) {
                const vals = viewRows.map(row => cellValEx(c, row)).filter(v => v !== null && v !== undefined);
                const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
                foot += `<td${hasRatioCol ? ' class="foot-avg"' : ''}>${avg === null ? "—" : avg.toFixed(4)}</td>`;
            } else {
                let s = 0;
                viewRows.forEach(row => { const v = cellVal(c, row); if (v !== null) s += v; });
                foot += `<td${hasRatioCol ? ' class="foot-sum"' : ''}>${s.toFixed(2)}</td>`;
            }
        });
        if (withTotal) {
            let s = 0;
            viewRows.forEach(row => { const v = totalVal(row); if (v !== null) s += v; });
            foot += `<td class="td-total${hasRatioCol ? ' foot-sum' : ''}">${s.toFixed(2)}</td>`;
        }
    } else {
        foot += `<td>—</td>` + cols.map(() => `<td>—</td>`).join("");
    }
    foot += "</tr>";
    tf.innerHTML = foot;
}

/* ===== 总渲染 ===== */
function render() {
    buildView();
    renderKpiCards();
    renderTableHeader();
    renderTable();
    renderChart();
}

/* ===== 初始化 ===== */
window.addEventListener('DOMContentLoaded', () => {
    // 支持 ?metric=elec|steam|water 直接打开指定指标（默认用电）
    const urlKey = new URLSearchParams(location.search).get("metric");
    if (urlKey && METRICS[urlKey]) {
        currentKey = urlKey;
        document.querySelectorAll(".metric-group button").forEach(b =>
            b.classList.toggle("active", b.getAttribute("data-key") === urlKey));
    }

    charts.c1 = initChart(document.getElementById("chart1"));
    charts.c2 = initChart(document.getElementById("chart2"));

    if (window.ResizeObserver) {
        const ro = new ResizeObserver(resizeCharts);
        ro.observe(document.querySelector("#chartPanel1 .p-body"));
        ro.observe(document.querySelector("#chartPanel2 .p-body"));
    }

    document.getElementById("btnDay").onclick = () => {
        granularity = "day";
        document.getElementById("btnDay").classList.add("active");
        document.getElementById("btnWeek").classList.remove("active");
        document.getElementById("btnMonth").classList.remove("active");
        render();
    };
    document.getElementById("btnWeek").onclick = () => {
        granularity = "week";
        document.getElementById("btnWeek").classList.add("active");
        document.getElementById("btnDay").classList.remove("active");
        document.getElementById("btnMonth").classList.remove("active");
        render();
    };
    document.getElementById("btnMonth").onclick = () => {
        granularity = "month";
        document.getElementById("btnMonth").classList.add("active");
        document.getElementById("btnDay").classList.remove("active");
        document.getElementById("btnWeek").classList.remove("active");
        render();
    };
    document.getElementById("btnUsage").onclick = () => {
        mode = "usage";
        document.getElementById("btnUsage").classList.add("active");
        document.getElementById("btnReading").classList.remove("active");
        render();
    };
    document.getElementById("btnReading").onclick = () => {
        mode = "reading";
        document.getElementById("btnReading").classList.add("active");
        document.getElementById("btnUsage").classList.remove("active");
        render();
    };
    document.getElementById("btnLine").onclick = () => { chartType = "line"; setActiveChartBtn("btnLine"); render(); };
    document.getElementById("btnBar").onclick = () => { chartType = "bar"; setActiveChartBtn("btnBar"); render(); };

    document.querySelectorAll(".metric-group button").forEach(btn => {
        btn.onclick = () => {
            document.querySelectorAll(".metric-group button").forEach(b => b.classList.remove("active"));
            btn.classList.add("active");
            currentKey = btn.getAttribute("data-key");
            sortState = { field: null, asc: false };
            render();
        };
    });

    document.getElementById("btnSearch").onclick = render;
    document.getElementById("btnLayout").onclick = () => {
        const main = document.querySelector(".page-main");
        const stacked = main.classList.toggle("stack");
        document.getElementById("btnLayout").innerText = stacked ? "上下布局" : "左右布局";
        document.getElementById("btnLayout").classList.toggle("active", stacked);
        requestAnimationFrame(resizeCharts);
    };
    document.getElementById("startDate").addEventListener("change", render);
    document.getElementById("endDate").addEventListener("change", render);
    document.getElementById("btnExport").onclick = exportExcel;

    window.addEventListener('resize', resizeCharts);
    loadData();
});

function setActiveChartBtn(activeId) {
    ["btnLine", "btnBar"].forEach(id => {
        document.getElementById(id).classList.toggle("active", id === activeId);
    });
}

/* 导出 Excel（后端生成，口径/粒度与页面一致） */
async function exportExcel() {
    const start = document.getElementById("startDate").value;
    const end = document.getElementById("endDate").value;
    const url = `/api/export/utilities?key=${currentKey}&start=${start}&end=${end}&granularity=${granularity}&mode=${mode}`;
    try {
        const resp = await fetch(url, { credentials: 'same-origin' });
        if (!resp.ok) {
            let j = null;
            try { j = await resp.json(); } catch (e) {}
            throw new Error((j && (j.msg || j.error)) || `导出失败（HTTP ${resp.status}）`);
        }
        const blob = await resp.blob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        const gText = granularity === "month" ? "按月" : (granularity === "week" ? "按周" : "按日");
        const mText = mode === "usage" ? "日用量" : "底数";
        a.download = `水电汽_${METRICS[currentKey].name}_${start}_至_${end}_${gText}_${mText}.xlsx`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(a.href);
    } catch (err) {
        alert(err.message || '导出失败');
    }
}
