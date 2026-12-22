// Platform differences in one place. Every function takes the platform (and its effects:
// file checks, commands it would run) as options, so all of it is tested on any OS.
export * from './which.ts';
export * from './spawn.ts';
export * from './kill.ts';
export * from './git.ts';
export * from './names.ts';
export * from './open.ts';
export * from './signals.ts';
export * from './gui-path.ts';
