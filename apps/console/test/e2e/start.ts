import { runFixture, runMockConsole } from './fixture';

if (process.argv.includes('--mock')) runMockConsole();
else runFixture();
