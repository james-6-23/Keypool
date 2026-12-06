import { describe, expect, it } from 'vitest';
import fixtures from '../../../fixtures/tester_parser_fixtures.json';
import {
  extractHost,
  isLocalEndpointUrl,
  maskApiKey,
  parseEndpointInput,
} from './parser';

describe('parseEndpointInput (shared golden fixtures)', () => {
  it('contains all 14 golden fixture cases', () => {
    expect(fixtures).toHaveLength(14);
  });

  for (const fixture of fixtures) {
    it(`matches golden fixture: ${fixture.name}`, () => {
      const actual = parseEndpointInput(fixture.input);
      expect(actual).toEqual(fixture.expected);
    });
  }
});

describe('maskApiKey & URL helpers', () => {
  it('masks standard and provider-prefixed API keys safely', () => {
    expect(
      maskApiKey('sk-z8kGcmFwTESTfixtureKEY0000000000000000000000hmlc'),
    ).toBe('sk-z8kGc…hmlc');
    expect(
      maskApiKey('sk-or-v1-envOpenRouterKey1234567890abcdef'),
    ).toBe('sk-or-v1-envO…cdef');
    expect(maskApiKey('')).toBe('');
    expect(maskApiKey('short')).toBe('sho…rt');
  });

  it('extracts host and detects local endpoints', () => {
    expect(extractHost('https://jojocode.com/v1')).toBe('jojocode.com');
    expect(extractHost('http://127.0.0.1:11434/v1')).toBe('127.0.0.1:11434');
    expect(extractHost('not-a-url')).toBeNull();
    expect(isLocalEndpointUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLocalEndpointUrl('http://localhost:1234/v1')).toBe(true);
    expect(isLocalEndpointUrl('http://192.168.1.20:8000/v1')).toBe(true);
    expect(isLocalEndpointUrl('https://jojocode.com/v1')).toBe(false);
  });
});
