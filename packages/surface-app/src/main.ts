// The app's entry: DevPin's tokens and components, the reference's --gf-* tokens, Codex's four sheets, the screens, then boot.
// @anchor support: the surface app's entry: loads the DevPin and brand style sheets and boots the shell
import './vendor/devpin/tokens.css';
import './vendor/devpin/components/bundle.css';
import './brand.css';
import './style.css';
import './trace.css';
import './compare.css';
import './guide.css';
import './guide-tab.css';
import { boot, screens } from './app.ts';
import { architectureTab } from './architecture.ts';
import { factoryTab } from './factory.ts';
import { guideTab } from './guide-tab.ts';
import { room } from './room.ts';
import { runsTab } from './run.ts';

screens.room = room;
screens.runs = runsTab;
screens.factory = factoryTab;
screens.architecture = architectureTab;
screens.guide = guideTab;
void boot(document.body);
