// A test file that forgets concurrentTests' end(): run by tests/helpers/concurrent.test.ts, never by the suite's glob.
import { concurrentTests } from '../../helpers/concurrent.ts';

const suite = concurrentTests('no end');
suite.test('never runs', () => {});
