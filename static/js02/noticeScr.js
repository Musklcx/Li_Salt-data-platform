// 信息公示页面JS
let currentMonth = "";
let currentYear = "";
let viewMode = "month";   // month=月看日 | year=年看月

/* 表头短名与后端 DETAIL_FIELDS 一一对应 */
const HEAD_FIELDS = [
    "碳酸锂产出", "硫酸钠", "蒸发前液量", "合成前液量",
    "卸渣量", "蒸发冷凝水", "碳酸钠", "投炭、氟量",
    "产出锂渣", "回投锂渣", "除氟剂渣", "镍渣", "104返镁液",
    "外排水量", "钴渣量", "清合成釜", "更换滤布", "割渣袋数"
];
const DETAIL_FIELDS = [
    "碳酸锂车间产出", "硫酸钠", "去蒸发前液处理量", "合成前液处理量",
    "压滤机卸渣量", "蒸发冷凝水", "碳酸钠车间消耗", "投活性炭、除氟剂量",
    "产出锂渣", "回投锂渣", "除氟剂渣", "镍渣", "104返镁液",
    "外排水量", "钴渣量", "清合成釜", "更换滤布", "割渣袋数"
];

$(function(){
    // 默认当月
    const now = new Date();
    currentMonth = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
    $("#monthSelect").val(currentMonth);
    currentYear = String(now.getFullYear());

    // 年份下拉：取 data_103 实际有数据的年份（降序），保证当前年也在列表里
    loadYearOptions();

    // 月度 / 年度切换
    $("#viewSwitch .view-btn").on("click", function(){
        const mode = $(this).data("view");
        if (mode === viewMode) return;
        viewMode = mode;
        $("#viewSwitch .view-btn").removeClass("active");
        $(this).addClass("active");
        $("#noticeTable").attr("data-view", viewMode);
        if (viewMode === "year") {
            $("#monthSelect").hide();
            $("#yearSelect").show();
            $("#datePickerLabel").text("年份选择：");
        } else {
            $("#yearSelect").hide();
            $("#monthSelect").show();
            $("#datePickerLabel").text("月份选择：");
        }
        doSearch();
    });

    // 搜索按钮点击
    $("#noticeSearchBtn").on("click", doSearch);

    // 支持 ?view=year 直达年度视图（默认月度）
    const params = new URLSearchParams(window.location.search);
    if (params.get("view") === "year") {
        viewMode = "year";
        $("#viewSwitch .view-btn").removeClass("active");
        $("#viewSwitch .view-btn[data-view='year']").addClass("active");
        $("#noticeTable").attr("data-view", "year");
        $("#monthSelect").hide();
        $("#yearSelect").show();
        $("#datePickerLabel").text("年份选择：");
    }

    // 页面初始化自动加载一次数据
    doSearch();
})

async function loadYearOptions() {
    try {
        const years = await request.get("/api/notice/years");
        const list = years && years.length ? years.slice() : [new Date().getFullYear()];
        const nowYear = new Date().getFullYear();
        if (!list.includes(nowYear)) list.unshift(nowYear);
        list.sort((a, b) => b - a);
        const $sel = $("#yearSelect");
        $sel.empty();
        list.forEach(y => $sel.append(`<option value="${y}">${y}年</option>`));
        currentYear = String(list[0]);
        $sel.val(currentYear);
    } catch (e) {
        $("#yearSelect").html(`<option value="${currentYear}">${currentYear}年</option>`);
    }
}

function doSearch() {
    const banzu = encodeURIComponent($("#banzuSelect").val());
    if (viewMode === "year") {
        currentYear = $("#yearSelect").val() || currentYear;
        loadNoticeYear(currentYear, banzu);
    } else {
        currentMonth = $("#monthSelect").val();
        loadNoticeData(currentMonth, banzu);
    }
}

/* 顶部 4 张卡片：月度看单月计划、年度看 12 个月计划之和，各班完成与比例同算法 */
function renderCards(title, planLi, planNa, sumRes) {
    $("#planTitle").html(title);
    $("#planLi").text(planLi.toFixed(1));
    $("#planNa").text(planNa.toFixed(1));

    // 每班均分计划 = 总计划 / 3
    const liPlanSingle = planLi / 3;
    const naPlanSingle = planNa / 3;

    // 甲班
    $("#jiaLi").text(sumRes.甲.sum_li.toFixed(1));
    $("#jiaNa").text(sumRes.甲.sum_na.toFixed(1));
    $("#jiaLiRate").text((liPlanSingle > 0 ? (sumRes.甲.sum_li / liPlanSingle * 100).toFixed(1) : 0) + "%");
    $("#jiaNaRate").text((naPlanSingle > 0 ? (sumRes.甲.sum_na / naPlanSingle * 100).toFixed(1) : 0) + "%");

    // 乙班
    $("#yiLi").text(sumRes.乙.sum_li.toFixed(1));
    $("#yiNa").text(sumRes.乙.sum_na.toFixed(1));
    $("#yiLiRate").text((liPlanSingle > 0 ? (sumRes.乙.sum_li / liPlanSingle * 100).toFixed(1) : 0) + "%");
    $("#yiNaRate").text((naPlanSingle > 0 ? (sumRes.乙.sum_na / naPlanSingle * 100).toFixed(1) : 0) + "%");

    // 丙班
    $("#bingLi").text(sumRes.丙.sum_li.toFixed(1));
    $("#bingNa").text(sumRes.丙.sum_na.toFixed(1));
    $("#bingLiRate").text((liPlanSingle > 0 ? (sumRes.丙.sum_li / liPlanSingle * 100).toFixed(1) : 0) + "%");
    $("#bingNaRate").text((naPlanSingle > 0 ? (sumRes.丙.sum_na / naPlanSingle * 100).toFixed(1) : 0) + "%");

    // 总产量 = 甲+乙+丙；差值 = 总产量 - 计划量
    const totalLi = sumRes.甲.sum_li + sumRes.乙.sum_li + sumRes.丙.sum_li;
    const totalNa = sumRes.甲.sum_na + sumRes.乙.sum_na + sumRes.丙.sum_na;
    const diffLi = totalLi - planLi;
    const diffNa = totalNa - planNa;

    $("#totalLi").text(totalLi.toFixed(1));
    $("#totalNa").text(totalNa.toFixed(1));
    $("#liDiffText").html(diffLi >= 0
        ? `<span style="color:#e53935;font-weight:bold;">超产 ${diffLi.toFixed(1)}</span>`
        : `<span style="color:#1e88e5;font-weight:bold;">欠产 ${Math.abs(diffLi).toFixed(1)}</span>`);
    $("#naDiffText").html(diffNa >= 0
        ? `<span style="color:#e53935;font-weight:bold;">超产 ${diffNa.toFixed(1)}</span>`
        : `<span style="color:#1e88e5;font-weight:bold;">欠产 ${Math.abs(diffNa).toFixed(1)}</span>`);
}

/* 表格：月度 = 日期/班组 + 每日明细；年度 = 月份（YYYY-MM）+ 该月累计，不再按天展开 */
function renderTableRows(rows, isYear, year) {
    let headHtml = isYear ? "<tr><th>月份</th>" : "<tr><th>日期</th><th>班组</th>";
    HEAD_FIELDS.forEach(h => { headHtml += `<th>${h}</th>`; });
    $("#noticeTableHead").html(headHtml + "</tr>");

    const $tbody = $("#noticeTableBody");
    const $tfoot = $("#noticeTableFoot");
    const colCount = isYear ? HEAD_FIELDS.length + 1 : HEAD_FIELDS.length + 2;

    if (!rows || !rows.length) {
        $tbody.html(`<tr class="table-empty"><td colspan="${colCount}">${isYear ? "该年份 / 班组下暂无数据" : "该月份 / 班组下暂无数据"}</td></tr>`);
        $tfoot.html("");
        return;
    }

    let html = "";
    rows.forEach(row => {
        html += "<tr>";
        if (isYear) {
            html += `<td>${year}-${String(row.月份).padStart(2, "0")}</td>`;
        } else {
            html += `<td>${row.日期 || ""}</td><td>${row.班组 || ""}</td>`;
        }
        DETAIL_FIELDS.forEach(f => {
            html += `<td>${Number(row[f] || 0).toFixed(2)}</td>`;
        });
        html += "</tr>";
    });
    $tbody.html(html);

    // 表格底部合计行：按当前筛选结果逐列累计（吸底常显）
    const sums = {};
    DETAIL_FIELDS.forEach(f => { sums[f] = 0; });
    rows.forEach(row => {
        DETAIL_FIELDS.forEach(f => { sums[f] += Number(row[f] || 0); });
    });
    let footHtml = isYear ? `<tr><td>合计</td>` : `<tr><td colspan="2">合计</td>`;
    DETAIL_FIELDS.forEach(f => {
        footHtml += `<td>${sums[f].toFixed(2)}</td>`;
    });
    $tfoot.html(footHtml + "</tr>");
}

async function loadNoticeData(month, banzu) {
    const planRes = await request.get(`/api/plan/get?month=${month}`);
    const sumRes = await request.get(`/api/notice/sum?month=${month}`);
    const listRes = await request.get(`/api/notice/list?month=${month}&banzu=${banzu}`);

    renderCards(`${month.replace("-", "年")}月计划:`, planRes.碳酸锂, planRes.硫酸钠, sumRes);
    renderTableRows(listRes, false);
}

async function loadNoticeYear(year, banzu) {
    const res = await request.get(`/api/notice/year?year=${year}&banzu=${banzu}`);
    renderCards(`${year}年计划:`, res.plan.碳酸锂, res.plan.硫酸钠, res.sum);
    renderTableRows(res.months, true, year);
}
