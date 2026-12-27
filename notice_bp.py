# -*- coding: utf-8 -*-
"""
班组工作量（通知公示）蓝图
--------------------------
- 页面：/notice
- 接口：/api/notice/list（月度明细表格）、/api/notice/sum（月度班组汇总卡片）
       /api/notice/years（可用年份）、/api/notice/year（年度按月累计表格 + 年度汇总）
数据访问统一走 db.py（主库 db_day.db）
"""
from flask import Blueprint, request, render_template
from db import query, fetchone
from resp import ok

notice_bp = Blueprint('notice', __name__)

# 表格里的 18 个数值字段（月度明细与年度按月累计共用）
DETAIL_FIELDS = [
    "碳酸锂车间产出", "硫酸钠", "去蒸发前液处理量", "合成前液处理量",
    "压滤机卸渣量", "蒸发冷凝水", "碳酸钠车间消耗", "投活性炭、除氟剂量",
    "产出锂渣", "回投锂渣", "除氟剂渣", "镍渣", "104返镁液",
    "外排水量", "钴渣量", "清合成釜", "更换滤布", "割渣袋数"
]

# 日期字段格式统一为 YYYY/MM/DD，用 substr 拆年、月（兼容补零）
YEAR_EXPR = "substr(日期,1,instr(日期,'/')-1)"
MONTH_EXPR = "substr(日期,instr(日期,'/')+1, instr(substr(日期,instr(日期,'/')+1),'/')-1)"


@notice_bp.route('/notice')
def page_notice():
    
    """班组工作量页面"""
    return render_template("notice.html")


@notice_bp.route("/api/notice/list")
def api_notice_list():
    """明细表格数据：年月 + 班组筛选"""
    month_str = request.args.get("month")
    banzu = request.args.get("banzu", "全部")
    year, mon = month_str.split("-")
    year_val = year
    mon_val = "%02d" % int(mon)  # 9 → 09，适配统一补零后的日期 2026/09/01

    sql_base = """
    SELECT
        日期,
        班组,
        `碳酸锂车间产出`,
        `硫酸钠`,
        `去蒸发前液处理量`,
        `合成前液处理量`,
        `压滤机卸渣量`,
        `蒸发冷凝水`,
        `碳酸钠车间消耗`,
        `投活性炭、除氟剂量`,
        `产出锂渣`,
        `回投锂渣`,
        `除氟剂渣`,
        `镍渣`,
        `104返镁液`,
        `外排水量`,
        `钴渣量`,
        `清合成釜`,
        `更换滤布`,
        `割渣袋数`
    FROM data_103
    WHERE
    substr(日期,1,instr(日期,'/')-1) = ?
    AND substr(日期,instr(日期,'/')+1, instr(substr(日期,instr(日期,'/')+1),'/')-1) = ?
    """
    params = [year_val, mon_val]
    if banzu != "全部":
        sql_base += " AND 班组 = ? "
        params.append(banzu)
    return ok(query(sql_base, params))


@notice_bp.route("/api/notice/sum")
def api_notice_sum():
    """按月聚合，甲、乙、丙各班汇总产量，用于顶部卡片"""
    month_str = request.args.get("month")
    year, mon = month_str.split("-")
    year_val = year
    mon_val = "%02d" % int(mon)  # 9 → 09，适配统一补零后的日期 2026/09/01

    rows = query("""
    SELECT
        班组,
        SUM(`碳酸锂车间产出`) AS sum_li,
        SUM(`硫酸钠`) AS sum_na
    FROM data_103
    WHERE
    substr(日期,1,instr(日期,'/')-1) = ?
    AND substr(日期,instr(日期,'/')+1, instr(substr(日期,instr(日期,'/')+1),'/')-1) = ?
    GROUP BY 班组
    """, [year_val, mon_val])

    out = {"甲": {"sum_li": 0, "sum_na": 0}, "乙": {"sum_li": 0, "sum_na": 0}, "丙": {"sum_li": 0, "sum_na": 0}}
    for r in rows:
        bz = r["班组"]
        if bz in out:
            out[bz]["sum_li"] = float(r["sum_li"] or 0)
            out[bz]["sum_na"] = float(r["sum_na"] or 0)
    return ok(out)


@notice_bp.route("/api/notice/years")
def api_notice_years():
    """data_103 中已有数据的年份（降序），供年度选择器使用"""
    rows = query(f"SELECT DISTINCT {YEAR_EXPR} AS 年份 FROM data_103 ORDER BY 年份 DESC")
    return ok([int(r["年份"]) for r in rows if str(r["年份"]).isdigit()])


@notice_bp.route("/api/notice/year")
def api_notice_year():
    """年度视图：年看月 —— 表格每月一行累计（不再按天展开）；顶部卡片为全年累计与年度计划"""
    year = str(request.args.get("year", "")).strip()
    banzu = request.args.get("banzu", "全部")
    year_val = year[:4] if year.isdigit() and len(year) >= 4 else ""

    # 年度计划 = month_plan 中该年 12 个月计划之和
    plan_row = fetchone(
        "SELECT SUM(碳酸锂) AS plan_li, SUM(硫酸钠) AS plan_na FROM month_plan WHERE 月份 LIKE ?",
        [f"{year_val}年%"]
    ) if year_val else None
    plan = {"碳酸锂": float((plan_row or {}).get("plan_li") or 0),
            "硫酸钠": float((plan_row or {}).get("plan_na") or 0)}

    # 各班全年累计（顶部卡片，与月度口径一致，不受班组筛选影响）
    sum_rows = query(f"""
    SELECT 班组, SUM(`碳酸锂车间产出`) AS sum_li, SUM(`硫酸钠`) AS sum_na
    FROM data_103
    WHERE {YEAR_EXPR} = ?
    GROUP BY 班组
    """, [year_val])
    sums = {"甲": {"sum_li": 0, "sum_na": 0}, "乙": {"sum_li": 0, "sum_na": 0}, "丙": {"sum_li": 0, "sum_na": 0}}
    for r in sum_rows:
        bz = r["班组"]
        if bz in sums:
            sums[bz]["sum_li"] = float(r["sum_li"] or 0)
            sums[bz]["sum_na"] = float(r["sum_na"] or 0)

    # 按月累计明细：GROUP BY 月份，每月一行（补零 "01"~"12"）
    sel_cols = ", ".join(f"SUM(`{f}`) AS `{f}`" for f in DETAIL_FIELDS)
    sql = f"""
    SELECT {MONTH_EXPR} AS 月份, {sel_cols}
    FROM data_103
    WHERE {YEAR_EXPR} = ?
    """
    params = [year_val]
    if banzu != "全部":
        sql += " AND 班组 = ? "
        params.append(banzu)
    sql += f" GROUP BY {MONTH_EXPR} ORDER BY {MONTH_EXPR}"
    months = query(sql, params)

    return ok({"plan": plan, "sum": sums, "months": months})
