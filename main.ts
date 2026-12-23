// Thin entrypoint: the byte scan lives in run.mjs, because Node
// strips types from main.ts at every start and that cost grows
// with the file; a one-line import keeps the start-up small.
import "./run.mjs";
