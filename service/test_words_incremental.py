"""增量快照不应为未采集词伪造热度历史。"""
import copy
import json
import tempfile
import unittest
from pathlib import Path

import words


class IncrementalMirrorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def sync(self, at, items):
        words.action(self.root, 'sync', {'at': at, 'items': copy.deepcopy(items)})
        saved = json.loads((self.root / 'words.json').read_text())
        return {w['kw']: w for w in saved['items']}

    def row(self, kw, heat, points=None):
        row = {'kw': kw, 'gpts': heat, 'groups': ['新词'], 'tags': []}
        if points is not None:
            row['points'] = points
        return row

    def test_signal_is_preserved_across_old_clients_and_archive(self):
        item = self.row('word', 1, [[1000, 1]])
        old = dict(at=1000, appearDate='2026-12-08', week=0, spark=[0, 4, 10])
        self.sync(1000, [dict(item, signal=old)])
        self.assertEqual(self.sync(2000, [item])['word']['signal'], old)
        new = dict(at=3000, burstDate='2026-12-11', week='zero')
        saved = self.sync(3000, [dict(item, archived=True, signal=new)])['word']
        self.assertEqual(saved['signal'], dict(new, appearDate='2026-12-08',spark=old['spark'],
                                                fieldAt={'appearDate':1000,'spark':1000}))
        self.assertEqual(saved['points'], [[1000, 1]])
        self.assertEqual(self.sync(4000, [dict(item, signal=old)])['word']['signal'], saved['signal'])
        later = dict(at=5000,burstDate='2026-12-21')
        updated = self.sync(5000, [dict(item, signal=later)])['word']['signal']
        self.assertEqual(updated['fieldAt'], {'appearDate':1000,'spark':1000,'week':3000})
        self.assertEqual(updated['week'], 'zero')
        self.assertEqual(updated['spark'], old['spark'])

    def test_invalid_signals_rejected(self):
        for fields in [dict(at=0),dict(week=True),dict(week='42'),dict(week=-101),dict(private=True),
                       dict(spark=[0,None]),dict(spark=[0]*31),dict(spark=[101]),dict(appearDate='2026-02-29')]:
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                self.sync(1000,[dict(self.row('word', 1),signal={'at':1000, **fields})])

    def test_delta_preserves_unobserved_history_and_records_changed_rows(self):
        old = self.row('old', 1, [[1000, 1]])
        self.sync(1000, [old, self.row('changed', 2, [[1000, 2]])])
        saved = self.sync(2000, [old, self.row('changed', 3, [[1000, 2], [2000, 3]]),
                                 self.row('fresh', 0, [[2000, 0]])])
        self.assertEqual(saved['old']['points'], [[1000, 1]])
        self.assertEqual(saved['changed']['points'], [[1000, 2], [2000, 3]])
        self.assertEqual(saved['fresh']['points'], [[2000, 0]])

    def test_legacy_snapshot_without_points_still_records_its_measurement(self):
        self.sync(1000, [self.row('old', 1)])
        saved = self.sync(2000, [self.row('old', 2)])
        self.assertEqual(saved['old']['points'], [[1000, 1], [2000, 2]])

    def test_replayed_row_does_not_overwrite_a_newer_measurement(self):
        self.sync(1000, [self.row('old', 1, [[1000, 1]])])
        self.sync(2000, [self.row('old', 2, [[1000, 1], [2000, 2]])])
        saved = self.sync(3000, [self.row('old', 1, [[1000, 1]])])
        self.assertEqual(saved['old']['gpts'], 2)
        self.assertEqual(saved['old']['points'], [[1000, 1], [2000, 2]])

    def test_explicit_empty_history_stays_empty_across_other_word_updates(self):
        pending = self.row('pending', None, [])
        self.sync(1000, [pending])
        saved = self.sync(2000, [pending, self.row('fresh', 1, [[2000, 1]])])
        self.assertEqual(saved['pending']['points'], [])
        self.assertIsNone(saved['pending']['gpts'])
        saved = self.sync(3000, [{**pending, 'archived': True}, self.row('fresh', 1, [[2000, 1]])])
        self.assertEqual(saved['pending']['points'], [])
        self.assertTrue(saved['pending']['archived'])

    def test_unknown_current_heat_preserves_real_history_without_claiming_an_old_value(self):
        self.sync(1000, [self.row('old', 2, [[1000, 2]])])
        saved = self.sync(2000, [self.row('old', None, [[1000, 2]])])
        self.assertIsNone(saved['old']['gpts'])
        self.assertEqual(saved['old']['points'], [[1000, 2]])

    def test_archived_same_source_correction_replaces_tie_but_keeps_newer_measurement(self):
        self.sync(1000, [self.row('old', 2, [[1000, 2]])])
        saved = self.sync(2000, [{**self.row('old', 3, [[1000, 3]]), 'archived': True}])
        self.assertEqual(saved['old']['gpts'], 3)
        self.assertEqual(saved['old']['points'], [[1000, 3]])
        self.sync(3000, [self.row('old', 9, [[1000, 3], [3000, 9]])])
        saved = self.sync(4000, [{**self.row('old', 4, [[1000, 4]]), 'archived': True}])
        self.assertEqual(saved['old']['gpts'], 9)
        self.assertEqual(saved['old']['points'], [[1000, 4], [3000, 9]])

    def test_archived_unknown_does_not_restore_a_numeric_prior(self):
        self.sync(1000, [self.row('old', 2, [[1000, 2]])])
        saved = self.sync(2000, [{**self.row('old', None, [[1000, 2]]), 'archived': True}])
        self.assertIsNone(saved['old']['gpts'])
        self.assertEqual(saved['old']['points'], [[1000, 2]])

    def test_legacy_null_marker_does_not_hide_measured_zero(self):
        self.sync(2000, [self.row('old', None, [[2000, None]])])
        for archived in (False, True):
            with self.subTest(archived=archived):
                saved = self.sync(3000 + int(archived), [{**self.row('old', 0, [[1000, 0], [2000, None]]), 'archived': archived}])
                self.assertEqual(saved['old']['gpts'], 0)
                self.assertEqual(saved['old']['points'], [[1000, 0]])

    def test_archived_field_enrichment_keeps_same_heat_version(self):
        pending = {**self.row('old', 0, [[1000, 0]]), 'slug': '/keywords', 'desc': '',
                   'rawDir': '工具', 'dir': '工具', 'fieldAt': {'gpts': 1000}}
        self.sync(2000, [pending])
        self.sync(3000, [{**pending, 'archived': True}])
        complete = {**pending, 'archived': True, 'slug': '/keywords/old', 'desc': 'complete',
                    'fieldAt': {'gpts': 1000, 'slug': 1000, 'desc': 1000}}
        saved = self.sync(4000, [complete])['old']
        self.assertEqual(saved['desc'], 'complete')
        self.assertEqual(saved['slug'], '/keywords/old')
        self.assertEqual(saved['points'], [[1000, 0]])
        newer = {**complete, 'desc': 'newer', 'fieldAt': {**complete['fieldAt'], 'desc': 5000}}
        self.sync(5000, [newer])
        saved = self.sync(6000, [complete])['old']
        self.assertEqual(saved['desc'], 'newer')
        self.assertEqual(saved['fieldAt']['desc'], 5000)
        legacy = {**complete, 'desc': 'stale legacy'}
        del legacy['fieldAt']
        saved = self.sync(7000, [legacy])['old']
        self.assertEqual(saved['desc'], 'newer')

    def test_field_times_are_validated_at_sync_boundary(self):
        for field_at in ([], {'unknown': 1000}, {'desc': '1000'}, {'desc': -1}):
            with self.subTest(field_at=field_at), self.assertRaisesRegex(ValueError, '来源时间'):
                self.sync(1000, [{**self.row('old', 0), 'fieldAt': field_at}])

    def test_older_tags_do_not_replace_an_observed_empty_tag_set(self):
        prior = {**self.row('old', 2, [[1000, 2]]), 'fieldAt': {'tags': 2000}}
        self.sync(2000, [prior])
        stale = {**prior, 'archived': True, 'tags': ['old'], 'fieldAt': {'tags': 1000}}
        saved = self.sync(3000, [stale])['old']
        self.assertEqual(saved['tags'], [])
        self.assertEqual(saved['fieldAt']['tags'], 2000)
        saved = self.sync(4000, [{**stale, 'tags': ['new'], 'fieldAt': {'tags': 3000}}])['old']
        self.assertEqual(saved['tags'], ['new'])

    def test_same_meaning_sync_preserves_direction_correction(self):
        prior = {**self.row('old', 2, [[1000, 2]]), 'dir': '游戏', 'rawDir': 'AI',
                 'desc': 'same', 'fieldAt': {'dir': 1000, 'desc': 1000}}
        self.sync(2000, [prior])
        saved = self.sync(3000, [{**prior, 'archived': True, 'dir': 'AI'}])['old']
        self.assertEqual(saved['dir'], '游戏')
        changed = {**prior, 'archived': True, 'desc': 'new meaning', 'dir': 'AI',
                   'fieldAt': {'dir': 1000, 'desc': 4000}}
        saved = self.sync(4000, [changed])['old']
        self.assertEqual(saved['dir'], 'AI')
        self.assertEqual(saved['desc'], 'new meaning')

    def test_omitted_heat_is_recomputed_from_corrected_numeric_history(self):
        self.sync(1000, [self.row('old', 5, [[1000, 5]])])
        correction = {**self.row('old', None, [[1000, 0]]), 'archived': True}
        del correction['gpts']
        saved = self.sync(2000, [correction])['old']
        self.assertEqual(saved['gpts'], 0)
        self.assertEqual(saved['points'], [[1000, 0]])

    def test_new_description_does_not_install_a_rejected_raw_direction(self):
        prior = {**self.row('old', 2, [[1000, 2]]), 'dir': 'AI', 'rawDir': 'AI',
                 'desc': 'old', 'fieldAt': {'dir': 3000, 'desc': 1000}}
        self.sync(4000, [prior])
        mixed = {**prior, 'archived': True, 'dir': '游戏', 'rawDir': '游戏',
                 'desc': 'newer', 'fieldAt': {'dir': 2000, 'desc': 5000}}
        saved = self.sync(5000, [mixed])['old']
        self.assertEqual(saved['rawDir'], 'AI')
        self.assertEqual(saved['dir'], 'AI')
        self.assertEqual(saved['fieldAt']['dir'], 3000)
        self.assertEqual(saved['desc'], 'newer')

    def test_observed_empty_raw_direction_is_preserved(self):
        prior = {**self.row('old', 2, [[1000, 2]]), 'dir': 'AI', 'rawDir': 'AI', 'fieldAt': {'dir': 3000}}
        self.sync(4000, [prior])
        cleared = {**prior, 'archived': True, 'dir': '', 'rawDir': '', 'fieldAt': {'dir': 5000}}
        saved = self.sync(5000, [cleared])['old']
        self.assertEqual(saved['rawDir'], '')
        self.assertEqual(saved['dir'], '')
        self.assertEqual(saved['fieldAt']['dir'], 5000)

    def test_omitted_heat_without_numeric_history_preserves_known_value(self):
        self.sync(1000, [self.row('old', 5, [])])
        omitted = {**self.row('old', None, []), 'archived': True}
        del omitted['gpts']
        saved = self.sync(2000, [omitted])['old']
        self.assertEqual(saved['gpts'], 5)
        self.assertEqual(saved['points'], [])

    def test_previously_accepted_bad_field_metadata_does_not_break_sync(self):
        self.sync(1000, [{**self.row('old', 0, [[1000, 0]]), 'desc': ''}])
        for i, bad in enumerate((None, 'legacy', {'desc': None}, {'unknown': 1000})):
            with self.subTest(bad=bad):
                path = self.root / 'words.json'
                snapshot = json.loads(path.read_text())
                snapshot['items'][0].update(fieldAt=bad, desc='')
                path.write_text(json.dumps(snapshot))
                complete = {**self.row('old', 0, [[1000, 0]]), 'archived': True,
                            'desc': 'complete', 'fieldAt': {'desc': 1000}}
                saved = self.sync(2000+i, [complete])['old']
                self.assertEqual(saved['desc'], 'complete')


if __name__ == '__main__':
    unittest.main()
