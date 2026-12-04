# -*- coding: utf-8 -*-
"""
数据对比蓝图
------------
- 页面：/data
- 接口：/api/output/all（data_103 按日聚合 + balance 外卖硫酸锂）、/api/plan/get（月度计划）
- 导出：/api/export/output（Excel，openpyxl 生成 xlsx）
数据访问统一走 db.py（主库 db_day.db）；外卖硫酸锂来自 db_balance.db 的 balance 表（1 天 1 行）
"""
import os
import sqlite3
from datetime import datetime, timedelta
from io import BytesIO
from flask import Blueprint, request, render_template, send_file
from openpyxl import Workbook
from db import query, fetchone
from resp import ok

data_bp = Blueprint('data', __name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
BALANCE_DB = os.path.join(BASE_DIR, 'data', 'db_balance.db')


def load_sale_lithium_map():
    """balance 表外卖硫酸锂 + 硫酸锂含量 → {datetime: (sale, content)}（1 天 1 行，按真实日期对齐 data_103）"""
    out = {}
    try:
        con = sqlite3.connect(BALANCE_DB, timeout=10)
        con.row_factory = sqlite3.Row
        try:
            for r in con.execute("SELECT [日期], [外卖硫酸锂], [硫酸锂含量] FROM [balance]"):
                dt = parse_raw_date(r["日期"])
                if dt is None:
                    continue
                def fnum(v):
                    try:
                        return float(v or 0)
                    except (TypeError, ValueError):
                        return 0.0
                out[dt] = (fnum(r["外卖硫酸锂"]), fnum(r["硫酸锂含量"]))
        finally:
            con.close()
    except sqlite3.Error:
        pass  # db_balance.db 不可用时按 0 处理，不影响其他指标
    return out


def format_date(s):
    """原始字符串 2026/9/1 → 2026/09/01"""
    if not s:
        return ""
    s = s.strip()
    fmt = "%Y/%m/%d"
    try:
        dt = datetime.strptime(s, fmt)
        return dt.strftime("%Y/%m/%d")
    except ValueError:
        pass
    return s


def parse_raw_date(s):
    """把原始日期字符串转为 datetime，用于排序"""
    s = s.strip()
    fmt = "%Y/%m/%d"
    try:
        return datetime.strptime(s, fmt)
    except ValueError:
        pass
    return None


@data_bp.route('/data')
def page_data():
    
    """数据对比页面"""
    return render_template("data.html")


@data_bp.route("/api/output/all")
def api_all():
    
    """日聚合数据（按指标返回全部日记录）"""
    return ok(get_all_rows())


def get_all_rows():
    """日聚合数据（与前端 dataScr.js 的原始数据一致，已排序、日期格式 2026/09/01）
    外卖硫酸锂来自 db_balance.db 的 balance 表，按日期对齐并入 data_103 行"""
    rows = query('''
    SELECT
    日期 AS raw_date,
    SUM(碳酸锂仓库出库) AS 碳酸锂仓库出库,
    SUM(碳酸锂车间产出) AS 碳酸锂车间产出,
    SUM(硫酸钠) AS 硫酸钠,
    SUM(硫酸钠干料) AS 硫酸钠干料,
    SUM(硫酸钠湿料) AS 硫酸钠湿料,
    SUM(硫酸钠杂质料) AS 硫酸钠杂质料,
    SUM(硫酸钠落地料) AS 硫酸钠落地料,
    SUM(碳酸钠车间消耗) AS 碳酸钠车间消耗,
    SUM(碳酸钠仓库出库) AS 碳酸钠仓库出库,
    SUM(外排水量) AS 外排水量
    FROM data_103
    GROUP BY raw_date
    ''')

    sale_map = load_sale_lithium_map()

    temp = []
    for d in rows:
        dt_obj = parse_raw_date(d["raw_date"])
        temp.append({"dt_obj": dt_obj, "raw": d})

    # 按真实时间排序，空时间排最后
    temp.sort(key=lambda x: x["dt_obj"] if x["dt_obj"] else datetime.max)

    res = []
    for item in temp:
        raw_row = item["raw"]
        sale, content = sale_map.get(item["dt_obj"], (0, 0))
        out = {
            "日期": format_date(raw_row["raw_date"]),
            "碳酸锂仓库出库": raw_row["碳酸锂仓库出库"],
            "碳酸锂车间产出": raw_row["碳酸锂车间产出"],
            "硫酸钠": raw_row["硫酸钠"],
            "硫酸钠干料": raw_row["硫酸钠干料"],
            "硫酸钠湿料": raw_row["硫酸钠湿料"],
            "硫酸钠杂质料": raw_row["硫酸钠杂质料"],
            "硫酸钠落地料": raw_row["硫酸钠落地料"],
            "碳酸钠车间消耗": raw_row["碳酸钠车间消耗"],
            "碳酸钠仓库出库": raw_row["碳酸钠仓库出库"],
            "外排水量": raw_row["外排水量"],
            "外卖硫酸锂": sale,
            "硫酸锂含量": content,
            "外卖锂含量": sale * content / 100.0   # 外卖硫酸锂(t) × 含量(%) ÷ 100 = 锂量(t)
        }
        res.append(out)
    return res


# 各指标导出列配置：{key: (表头列表, 字段列表)}
EXPORT_COLUMNS = {
    "lithium": (["日期", "碳酸锂车间产出", "碳酸锂仓库出库"],
                ["日期", "碳酸锂车间产出", "碳酸锂仓库出库"]),
    "sodiumSulfate": (["日期", "硫酸钠日累计", "干料", "湿料", "杂质料", "落地料"],
                      ["日期", "硫酸钠", "硫酸钠干料", "硫酸钠湿料", "硫酸钠杂质料", "硫酸钠落地料"]),
    "sodiumCarbonate": (["日期", "碳酸钠车间消耗", "碳酸钠仓库出库"],
                        ["日期", "碳酸钠车间消耗", "碳酸钠仓库出库"]),
    "drain": (["日期", "外排水量"],
              ["日期", "外排水量"]),
    "lithiumSale": (["日期", "外卖硫酸锂", "硫酸锂含量(%)", "外卖锂含量"],
                    ["日期", "外卖硫酸锂", "硫酸锂含量", "外卖锂含量"]),
}


@data_bp.route("/api/export/output")
def api_export_output():
    """导出 Excel：按指标 key + 日期范围(start~end 含) + 粒度(day/month) 生成 xlsx"""
    key = request.args.get("key", "lithium")
    start = request.args.get("start", "")   # 2026-08-31
    end = request.args.get("end", "")       # 2026-09-30
    granularity = request.args.get("granularity", "day")

    headers, fields = EXPORT_COLUMNS.get(key, EXPORT_COLUMNS["lithium"])
    rows = get_all_rows()

    # 1) 按日期范围过滤（与前端 filterByDate 一致：start 含、end 含）
    def dt_of(dstr):
        try:
            return datetime.strptime(dstr, "%Y/%m/%d")
        except (ValueError, TypeError):
            return None

    start_dt = datetime.strptime(start, "%Y-%m-%d") if start else None
    end_dt = datetime.strptime(end, "%Y-%m-%d") if end else None

    filtered = []
    for r in rows:
        d = dt_of(r["日期"])
        if d is None:
            continue
        if start_dt and d < start_dt:
            continue
        if end_dt and d > end_dt:
            continue
        filtered.append(r)

    # 2) 按月聚合（与前端 groupByMonth 逻辑一致）
    if granularity == "month":
        agg = {}
        for r in filtered:
            m = r["日期"][:7]  # "2026/09/01"[:7] → "2026/09"
            if m not in agg:
                agg[m] = dict(r)
                agg[m]["日期"] = m
            else:
                for f in fields:
                    if f in ("日期", "硫酸锂含量"):
                        continue  # 含量是百分比，不累加，聚合后按加权重算
                    agg[m][f] = float(agg[m].get(f) or 0) + float(r.get(f) or 0)
        filtered = list(agg.values())

    # 2b) 按周聚合（与前端 groupByWeek 逻辑一致：自然周，周一为起点）
    if granularity == "week":
        agg = {}
        for r in filtered:
            d = dt_of(r["日期"])
            monday = d - timedelta(days=d.weekday())
            wk = monday.strftime("%Y/%m/%d")
            if wk not in agg:
                b = dict(r)
                b["日期"] = wk
                b["_dmin"] = b["_dmax"] = d
                agg[wk] = b
            else:
                b = agg[wk]
                b["_dmin"] = min(b["_dmin"], d)
                b["_dmax"] = max(b["_dmax"], d)
                for f in fields:
                    if f in ("日期", "硫酸锂含量"):
                        continue  # 含量是百分比，不累加，聚合后按加权重算
                    b[f] = float(b.get(f) or 0) + float(r.get(f) or 0)
        filtered = []
        for b in agg.values():   # dict 保持插入序 = 日期序
            label = f"{b['_dmin'].strftime('%m/%d')}~{b['_dmax'].strftime('%m/%d')}"
            out = dict(b)
            out["日期"] = label
            out.pop("_dmin", None)
            out.pop("_dmax", None)
            filtered.append(out)

    # 2c) 周/月聚合后按加权口径重算硫酸锂含量 = 外卖锂含量 ÷ 外卖硫酸锂 × 100
    if granularity in ("month", "week") and "硫酸锂含量" in fields:
        for r in filtered:
            sale = float(r.get("外卖硫酸锂") or 0)
            li = float(r.get("外卖锂含量") or 0)
            r["硫酸锂含量"] = (li / sale * 100.0) if sale else 0.0

    # 3) openpyxl 生成 xlsx
    wb = Workbook()
    ws = wb.active
    ws.title = key
    ws.append(headers)
    for r in filtered:
        row_vals = []
        for f in fields:
            v = r.get(f)
            if f == "日期":
                row_vals.append(v or "")
            else:
                row_vals.append(round(float(v or 0), 2))
        ws.append(row_vals)

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    fname = f"产量数据_{key}_{start or 'all'}_{end or 'all'}_{granularity}.xlsx"
    return send_file(buf, as_attachment=True, download_name=fname,
                     mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")


@data_bp.route("/api/chart/events")
def api_chart_events():
    """图表事件标注（db_day.db 的 chart_event 表，后台手工维护）
    返回全部事件；类型决定渲染方式：异常→图钉(markPoint)、检修→色带(markArea)、变更→标线(markLine)
    日期统一格式化为 2026/09/01，与图表 X 轴标签一致"""
    rows = query("SELECT ID, 指标, 类型, 开始日期, 结束日期, 说明, 系列名 FROM chart_event ORDER BY ID")
    res = []
    for r in rows:
        d1 = parse_raw_date(r["开始日期"])
        if d1 is None:
            continue  # 日期写错的行跳过，不影响其他事件
        d2 = parse_raw_date(r["结束日期"] or "") if r["结束日期"] else None
        res.append({
            "ID": r["ID"],
            "指标": r["指标"],
            "类型": r["类型"],
            "开始": format_date(r["开始日期"]),
            "结束": format_date(r["结束日期"]) if d2 else None,
            "说明": r["说明"],
            "系列名": r["系列名"] or None
        })
    return ok(res)


@data_bp.route("/api/plan/get")
def api_plan_get():
    """读取month_plan月度计划表，前端参数 yyyy-mm"""
    month_str = request.args.get("month")  # 例如 "2026-09"
    # 把 "2026-09" 转成 "2026年09月"，匹配数据库month_plan表的月份字段
    # （月份已统一为补零格式，见 tools/normalize_dates.py）
    year, mon = month_str.split("-")
    db_month_text = f"{int(year):04d}年{int(mon):02d}月"

    row = fetchone("SELECT 碳酸锂,硫酸钠 FROM month_plan WHERE 月份 = ?", [db_month_text])
    if row is None:
        return ok({"碳酸锂": 0, "硫酸钠": 0})
    return ok({
        "碳酸锂": float(row["碳酸锂"]),
        "硫酸钠": float(row["硫酸钠"])
    })
