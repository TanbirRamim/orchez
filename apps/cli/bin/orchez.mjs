#!/usr/bin/env node
// Thin launcher: run the TypeScript entry through tsx so there is no build step yet.
import { register } from 'tsx/esm/api';
register();
await import('../src/main.ts');
