import importlib.util
import pathlib
import unittest

spec=importlib.util.spec_from_file_location('register',pathlib.Path(__file__).parent.parent/'register-peter.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class RegistryTest(unittest.TestCase):
    def setUp(self):
        self.rows=[{'id':'sources-twin','profile':'ingesta_eventos','tokenHash':'a'*64},{'id':'sources-ava','profile':'public_ingest','tokenHash':'b'*64}]
    def test_only_peter_added_and_revoked(self):
        new=m.plan(self.rows,'c'*64)
        self.assertEqual(new[:-1],self.rows)
        self.assertEqual(new[-1],{'id':'sources-peter','profile':'ingesta_eventos','tokenHash':'c'*64})
        self.assertEqual(m.plan(new,'c'*64),new)
        self.assertEqual(m.plan(new,'c'*64,revoke=True),self.rows)
    def test_conflict_never_overwrites(self):
        with self.assertRaises(ValueError): m.plan(self.rows,'a'*64)
        with self.assertRaises(ValueError): m.plan(m.plan(self.rows,'c'*64),'d'*64)
        with self.assertRaises(ValueError): m.plan(m.plan(self.rows,'c'*64),'d'*64,revoke=True)
    def test_unknown_profile_and_no_common_profile_fail(self):
        with self.assertRaises(ValueError): m.plan(self.rows[:0],'c'*64)
        with self.assertRaises(ValueError): m.plan(self.rows+[{'id':'sources-test','tokenHash':'f'*64,'profile':'ops'}],'c'*64)

if __name__=='__main__': unittest.main()
