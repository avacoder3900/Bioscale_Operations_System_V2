import { describe, it, expect } from 'vitest';
import { hostsOf, isLocalUri } from './local-uri';

describe('isLocalUri', () => {
	it('accepts localhost and 127.0.0.1', () => {
		expect(isLocalUri('mongodb://127.0.0.1:27017/bims_dev')).toBe(true);
		expect(isLocalUri('mongodb://localhost/bims_dev')).toBe(true);
		expect(isLocalUri('mongodb://user:pw@LOCALHOST:27017/bims_dev?retryWrites=true')).toBe(true);
		expect(isLocalUri('mongodb://[::1]:27017/bims_dev')).toBe(true);
	});
	it('refuses anything else', () => {
		expect(isLocalUri('mongodb+srv://u:p@cluster0.example.mongodb.net/bioscale')).toBe(false);
		expect(isLocalUri('mongodb+srv://localhost/bioscale')).toBe(false);
		expect(isLocalUri('mongodb://u:p@127.0.0.1:27017,db.example.com:27017/b')).toBe(false);
		expect(isLocalUri('mongodb://u:127.0.0.1@db.example.com/b')).toBe(false);
		expect(isLocalUri('mongodb://127.0.0.1.example.com/b')).toBe(false);
		expect(isLocalUri('mongodb://10.0.0.5/b')).toBe(false);
		expect(isLocalUri('')).toBe(false);
		expect(isLocalUri('not a uri')).toBe(false);
	});
	it('lists the hosts', () => {
		expect(hostsOf('mongodb://u:p@a.example:1,b.example:2/db')).toEqual(['a.example', 'b.example']);
	});
});
