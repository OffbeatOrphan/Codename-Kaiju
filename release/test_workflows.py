"""Tests that hold the workflows to a safety rule: every job a pull request starts
runs only in the owner's repo, never in a fork's. The publishing workflow's own: test_publishversion.py.

    python3 -I -m unittest discover -s release -p 'test_workflows.py'
"""
import os
import re
import unittest

WORKFLOWS = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '.github', 'workflows')


def read(name):
    with open(os.path.join(WORKFLOWS, name)) as f:
        return f.read()


def jobs(text):
    """Each job's lines, from its id to the next job's."""
    return [job for job in re.split(r'^(?=  [\w-]+:\n)', text[re.search(r'^jobs:\n', text, re.M).end():], flags=re.M) if job.strip()]


class WorkflowTest(unittest.TestCase):
    def test_every_job_a_pull_request_starts_runs_only_in_the_owners_repo(self):
        for name in sorted(os.listdir(WORKFLOWS)):
            text = read(name)
            if not re.search(r'^  pull_request:', text, re.M):
                continue
            for job in jobs(text):
                with self.subTest(f'{name}: {job.splitlines()[0].strip()}'):
                    self.assertRegex(job, r"(?m)^    if: (?:always\(\) && )?github\.repository_owner == 'OffbeatOrphan'$")

    def test_the_job_reader_sees_each_job(self):
        text = 'on:\n  pull_request:\njobs:\n  a:\n    if: x\n    steps: []\n  b-c:\n    runs-on: y\n'
        self.assertEqual(jobs(text), ['  a:\n    if: x\n    steps: []\n', '  b-c:\n    runs-on: y\n'])


if __name__ == '__main__':
    unittest.main()
