# -*- coding: utf-8 -*-
"""
化验数据蓝图
------------
- 页面：/assay（导航「数据对比」下拉内）
- 接口：/api/assay/all（按日期范围读 Li_assay）
- 导出：/api/export/assay（Excel，openpyxl 生成 xlsx）
数据源：主库 db_day.db 的 Li_assay 表
        列：日期 / 批次 / 碳酸锂含量 / 水分 / 氟含量 / 磁性物质 / 结果判定 / 锂金属锂
        批次为唯一键；含量、水分为百分数，氟含量/磁性物质按化验原始单位展示。
        锂金属锂（吨）= 每批固定 2 吨 ×(1-水分/100)×(碳酸锂含量/100)×13.88/73.89。
"""
import os
from io import BytesIO

from flask import Blueprint, request, render_template, send_file
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from db import query
from resp import ok

assay_bp = Blueprint('assay', __name__)

# 输出列（顺序即页面/导出列顺序）
COLS = ["日期", "批次", "碳酸锂含量", "水分", "氟含量", "磁性物质", "锂金属锂", "结果判定"]
# 带单位的表头（页面图例、导出表头用）
HEAD = ["日期", "批次", "碳酸锂含量(%)", "水分(%)", "氟含量", "磁性物质", "锂金属锂(吨)", "结果判定"]


def _norm_date(v):
    """统一成 YYYY/MM/DD 便于字符串比较/排序"""
    s = str(v or "").strip().replace("-", "/").replace(".", "/")
    return s


def _load_rows(start=None, end=None):
    """按日期范围读取化验记录，返回 [{列: 值}]，按日期、批次升序"""
    sql = "SELECT [日期],[批次],[碳酸锂含量],[水分],[氟含量],[磁性物质],[锂金属锂],[结果判定] FROM [Li_assay]"
    where, params = [], []
    if start:
        where.append("replace(replace([日期],'-','/'),'.','/') >= ?")
        params.append(_norm_date(start))
    if end:
        where.append("replace(replace([日期],'-','/'),'.','/') <= ?")
        params.append(_norm_date(end))
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY replace(replace([日期],'-','/'),'.','/'), [批次]"
    rows = query(sql, params)
    # 统一日期格式回显
    for r in rows:
        r["日期"] = _norm_date(r.get("日期"))
    return rows


@assay_bp.route('/assay')
def page_assay():
    return render_template("assay.html")


@assay_bp.route('/api/assay/all')
def api_all():
    start = request.args.get("start")
    end = request.args.get("end")
    rows = _load_rows(start, end)
    return ok({"rows": rows, "cols": COLS, "head": HEAD})


@assay_bp.route('/api/export/assay')
def api_export():
    start = request.args.get("start")
    end = request.args.get("end")
    rows = _load_rows(start, end)

    wb = Workbook()
    ws = wb.active
    ws.title = "化验数据"

    head_fill = PatternFill("solid", fgColor="205493")
    head_font = Font(color="FFFFFF", bold=True, size=11)
    center = Alignment(horizontal="center", vertical="center")
    for c, name in enumerate(HEAD, 1):
        cell = ws.cell(row=1, column=c, value=name)
        cell.fill = head_fill
        cell.font = head_font
        cell.alignment = center

    for i, r in enumerate(rows, 2):
        for c, key in enumerate(COLS, 1):
            ws.cell(row=i, column=c, value=r.get(key))

    widths = [14, 16, 15, 11, 11, 13, 14, 12]
    for c, w in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(c)].width = w
    ws.freeze_panes = "A2"

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    span = ""
    if start or end:
        span = "_" + (start or "起").replace("/", "") + "-" + (end or "今").replace("/", "")
    fname = f"化验数据{span}.xlsx"
    return send_file(buf, as_attachment=True, download_name=fname,
                     mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
