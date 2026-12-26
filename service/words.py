"""找词的本机镜像。采集快照与手动标记独立，刷新词表不覆盖用户操作。"""
import json
import math
import os
import threading

_lock = threading.Lock()


def _read(path, default):
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return default
    except ValueError:
        raise OSError('损坏的找词数据') from None


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix('.tmp')
    temp.write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False), encoding='utf-8')
    os.replace(temp, path)


def _heat(value):
    return value is None or (type(value) in (int, float) and 0 <= value < 1e20 and math.isfinite(value))


def _stamp(value):
    return type(value) is int and 0 < value < 9007199254740991


def _keyword(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= 1024


def _validate(req):
    if not _stamp(req.get('at')) or not isinstance(req.get('items'), list) or not req['items']:
        raise ValueError('词表为空或时间无效')
    if not isinstance(req.get('coverage', ''), str):
        raise ValueError('无效来源')
    seen = set()
    for row in req['items']:
        if not isinstance(row, dict) or not _keyword(row.get('kw')) or row['kw'] in seen:
            raise ValueError('词表含无效词或重复词')
        seen.add(row['kw'])
        if (not _heat(row.get('gpts')) or type(row.get('archived', False)) is not bool or
                not all(isinstance(row.get(k, ''), str) for k in ('dir','rawDir','slug','verdict','desc','day')) or
                not all(isinstance(row.get(k), list) and all(isinstance(t, str) for t in row[k])
                        for k in ('groups','tags'))):
            raise ValueError('词条字段无效')
        field_at = row.get('fieldAt', {})
        if (not isinstance(field_at, dict) or not all(
                k in ('dir', 'tags', 'verdict', 'gpts', 'desc', 'slug') and _stamp(v)
                for k, v in field_at.items())):
            raise ValueError('词条来源时间无效')
        points = row.get('points', [])
        if not isinstance(points, list) or len(points) > 30 or not all(
                isinstance(p, list) and len(p) == 2 and _stamp(p[0]) and _heat(p[1]) for p in points):
            raise ValueError('历史热度无效')


def _merge(old, new):
    # 新 Chrome 配置文件可能只有四榜。补回本机已有的历史和更早的采样。
    by_kw = {row['kw']: row for row in old['items']}
    for row in new['items']:
        if 'points' in row:
            row['points'] = [p for p in row['points'] if p[1] is not None]
        prior = by_kw.pop(row['kw'], None)
        if not prior:
            continue
        unknown = 'gpts' in row and row['gpts'] is None
        current_heat = row.get('gpts')
        points = {t: v for t, v in prior.get('points', [[old['at'], prior['gpts']]] if prior.get('gpts') is not None else []) if v is not None}
        incoming = dict(row.get('points', []))
        if row.get('archived') and max(incoming, default=0) <= max(points, default=0):
            # 旧热度不能回写，但同一词义的分类可以单独更新。
            corrected = (row.get('rawDir') == prior.get('rawDir', prior.get('dir')) and
                         row.get('desc', '') == prior.get('desc', '') and
                         row.get('dir') and row['dir'] != row.get('rawDir'))
            # 热度相同不代表资料没变；按字段来源补资料，旧客户端只能补空缺。
            stored_at = prior.get('fieldAt')
            field_at = {k: v for k, v in stored_at.items()
                        if k in ('dir', 'tags', 'verdict', 'gpts', 'desc', 'slug') and _stamp(v)} if isinstance(stored_at, dict) else {}
            enriched = {}
            for key in ('rawDir', 'tags', 'verdict', 'desc', 'slug'):
                field = 'dir' if key == 'rawDir' else key
                value = row.get(key)
                valid = bool(value) and not (key == 'slug' and value == '/keywords')
                empty = not prior.get(key) or (key == 'slug' and prior[key] == '/keywords')
                time = row.get('fieldAt', {}).get(field)
                fallback = next((t for t in (prior.get('observedAt'), prior.get('sourceAt'), old['at']) if _stamp(t)), 0)
                previous = field_at.get(field, fallback)
                if key in row and ((time is not None and time >= previous) or (valid and empty and field not in field_at)):
                    enriched[key] = value
                    if time is not None:
                        field_at[field] = time
            meaning_changed = any(k in enriched and enriched[k] != prior.get(k) for k in ('rawDir', 'desc'))
            raw_direction = enriched['rawDir'] if 'rawDir' in enriched else prior.get('rawDir', prior.get('dir', ''))
            direction = prior.get('dir', '')
            if corrected or meaning_changed:
                direction = (row.get('dir') or raw_direction) if row.get('rawDir') == raw_direction else raw_direction
            row.update(prior, archived=True, dir=direction)
            row.update(enriched)
            row['fieldAt'] = field_at
            if unknown:
                row['gpts'] = None
        points.update(incoming)
        # 新客户端带逐词观测时间；快照时间不是每个词的采集时间。
        if not row.get('archived') and 'points' not in row and row.get('gpts') is not None:
            points[new['at']] = row.get('gpts')
        row['points'] = [[t, points[t]] for t in sorted(points)[-30:]]
        if unknown:
            row['gpts'] = None
        elif row['points']:
            row['gpts'] = row['points'][-1][1]
        else:
            row['gpts'] = current_heat if current_heat is not None else row.get('gpts')
        row['day'] = prior.get('day', '')
    new['items'].extend({**row, 'archived': True} for row in by_kw.values())
    return new


# 只保留一份词名索引。同一批次纠正方向后，网页也能识别原子替换的新文件。
_index = None


def _revision(path):
    try:
        st = path.stat()
    except FileNotFoundError:
        return 'empty'
    return f'{st.st_ino}-{st.st_mtime_ns}-{st.st_size}'


def action(root, name, req):
    global _index
    if not isinstance(req, dict):
        raise ValueError('请求格式错误')
    path, flags = root / 'words.json', root / 'word-marks.json'
    if name == 'sync':
        _validate(req)
    with _lock:
        saved = _read(flags, {})
        revision = _revision(path)
        send_rows = name == 'list' and req.get('revision') != revision
        if name == 'sync' or send_rows or not _index or _index[:2] != (path, revision):
            snap = _read(path, {'at': 0, 'items': []})
            if name == 'sync' and req['at'] >= snap['at']:
                merged = _merge(snap, {k: req[k] for k in ('items', 'at', 'coverage') if k in req})
                if merged != snap:
                    _write(path, merged)
                    revision = _revision(path)
                    snap = merged
            _index = (path, revision, snap['at'], {row['kw'] for row in snap['items']})
        _, _, at, available = _index
        marks = saved.get('marks', {})
        versions = saved.get('versions', {})
        accepted, conflicts = [], []
        if name == 'mark':
            # 早期格式是每词最后一个操作编号，升级后仍须识别它的重试。
            rejected = set(saved.get('conflictIds', []))
            receipts = set(saved.get('appliedIds', []))
            receipts.update(saved.get('receipts', {}).values())
            last_ops = saved.get('lastOps', {})
            changes = req.get('changes', [req])
            if not isinstance(changes, list) or not changes:
                raise ValueError('缺少标记')
            for change in changes:
                if not isinstance(change, dict):
                    raise ValueError('标记格式错误')
                kw, mark, op = change.get('kw'), change.get('mark'), change.get('id')
                if not _keyword(kw) or mark not in ('favorite', 'ignored', ''):
                    raise ValueError('词条或标记无效')
                if 'changes' in req and (not isinstance(op, str) or not 0 < len(op) <= 64):
                    raise ValueError('标记操作编号无效')
                if kw not in marks and kw not in available:
                    if 'changes' in req:
                        continue
                    raise ValueError('请先同步词表')
                accepted.append(kw)
                if 'changes' in req:
                    if op in rejected:
                        conflicts.append(kw)
                        continue
                    if op in receipts:
                        continue
                    receipts.add(op)
                # 清除标记也保留版本，防止迟到的离线操作恢复旧标记。
                version = versions.get(kw, 0)
                # 上一次写入后丢了响应，只有它仍是最后一次改动才允许接着撤销。
                after = change.get('after', [])
                own_retry = ('changes' in req and isinstance(after, list) and
                             kw in last_ops and last_ops[kw] in after)
                if change.get('version', version) != version and not own_retry:
                    if marks.get(kw, '') != mark:
                        conflicts.append(kw)
                        if 'changes' in req:
                            rejected.add(op)
                    continue
                versions[kw] = version + 1
                if 'changes' in req:
                    last_ops[kw] = op
                else:
                    last_ops.pop(kw, None)
                if mark:
                    marks[kw] = mark
                else:
                    marks.pop(kw, None)
            _write(flags, {'marks': marks, 'versions': versions, 'lastOps': last_ops,
                           'appliedIds': sorted(receipts - rejected), 'conflictIds': sorted(rejected)})
        return {**(snap if send_rows else {'at': at}), 'revision': revision, 'marks': marks,
                'versions': versions, 'accepted': accepted, 'conflicts': conflicts}
