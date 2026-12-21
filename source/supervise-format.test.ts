import {expect, test} from 'bun:test';
import {describeOrdinaryOpen} from './supervise-format.ts';

// The rail at its default width cuts its header at about 40 columns, so the
// header leads with the key and the rest goes to the error list.
test('an open that could not tell an epic says so in a header the rail has room for, and in full', () => {
	const notice = describeOrdinaryOpen('epic-unknown', 'STA-123');
	expect(notice?.header.startsWith('STA-123')).toBe(true);
	expect(notice!.header.length).toBeLessThanOrEqual(40);
	expect(notice?.detail).toBe(
		"Pappardelle couldn't tell whether STA-123 is an epic, so it opened as an ordinary space. `pappardelle station-chef STA-123` makes it a station chef",
	);
	expect(describeOrdinaryOpen('plain', 'STA-123')).toBe(null);
});
