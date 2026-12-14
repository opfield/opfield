// The schema barrel first, in its production order: the per-table modules import each other circularly.
import '@/db/schema/index.js';
import { describe, expect, it } from 'vitest';
import { mayPlaceRentedNodeIn } from './hosting-provisioning.service.js';

const FOLDER = '0b3d7f0e-1111-4c1a-9d2e-3f4a5b6c7d8e';
const OTHER = '0b3d7f0e-2222-4c1a-9d2e-3f4a5b6c7d8e';

describe('rented node destination folder', () => {
  it('places a rented node in a node folder with nodes:create or nodes:manage there', () => {
    expect(mayPlaceRentedNodeIn(['nodes:create'], FOLDER)).toBe(true);
    expect(mayPlaceRentedNodeIn([`nodes:create:folder/${FOLDER}`], FOLDER)).toBe(true);
    expect(mayPlaceRentedNodeIn(['nodes:manage'], FOLDER)).toBe(true);
    expect(mayPlaceRentedNodeIn([`nodes:manage:folder/${FOLDER}`], FOLDER)).toBe(true);
  });

  it('refuses another folder, the hosting scope alone and the retired folder scope', () => {
    expect(mayPlaceRentedNodeIn([`nodes:create:folder/${OTHER}`], FOLDER)).toBe(false);
    expect(mayPlaceRentedNodeIn([`nodes:manage:folder/${OTHER}`], FOLDER)).toBe(false);
    expect(mayPlaceRentedNodeIn(['hosting:resources:create'], FOLDER)).toBe(false);
    expect(mayPlaceRentedNodeIn(['nodes:details', `nodes:folders:manage:folder/${FOLDER}`], FOLDER)).toBe(false);
  });
});
