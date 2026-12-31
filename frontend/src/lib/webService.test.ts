import { describe, expect, it } from 'vitest';
import { atFirst, nameFor } from './webService';

const act = (id: string, looks = true, old = false) => ({ id, text: id, looks, old });
describe('a web service for agents', () => {
  it('ticks what only looks, and nothing when that is a lot', () => {
    expect(atFirst([act('find'), act('remove', false), act('older', true, true)])).toEqual(['find']);
    expect(atFirst(Array.from({ length: 13 }, (_, i) => act(`a${i}`)))).toEqual([]);
  });
  it('gives it a usable name', () => {
    expect(nameFor('Swagger Petstore - OpenAPI 3.0')).toBe('swagger_petstore');
    expect(nameFor('weather.gov API')).toBe('weather_gov');
    expect(nameFor('API v1')).toBe('web_service');
    expect(nameFor('3scale')).toBe('_3scale');
  });
});
