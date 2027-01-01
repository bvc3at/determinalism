# Changelog
All notable changes to this project will be documented in this file. See [conventional commits](https://www.conventionalcommits.org/) for commit guidelines.

- - -
## [v0.2.0](https://github.com/bvc3at/determinalism/compare/3619f0d91e46a017d2e2394db3b389a4163bf584..v0.2.0) - 2027-01-01
#### Features
- ![BREAKING](https://img.shields.io/badge/BREAKING-red) fork a terminal conversation between turns (#13) - ([9de5e44](https://github.com/bvc3at/determinalism/commit/9de5e44eedc27d37eac6233cc1c3e2dc0e81d0b2)) - Di
- ![BREAKING](https://img.shields.io/badge/BREAKING-red) restart a terminal agent in the same conversation (#12) - ([1a4a3f1](https://github.com/bvc3at/determinalism/commit/1a4a3f157adb1de93812efca9ab8af2ebfe6a672)) - Di
- ![BREAKING](https://img.shields.io/badge/BREAKING-red) pause model responses and inspect live transcripts (#11) - ([16cc008](https://github.com/bvc3at/determinalism/commit/16cc008984089084f90a5b1c23e9fcd98932d914)) - Di
- ![BREAKING](https://img.shields.io/badge/BREAKING-red) send multiple prompts in one agent session (#10) - ([66662b2](https://github.com/bvc3at/determinalism/commit/66662b24c46049c966536bc2806f55b8d3ff5ae1)) - Di

- - -

## [v0.1.0](https://github.com/bvc3at/determinalism/compare/ba0fb4a1d78760344964e568b1ffa03d403adf87..v0.1.0) - 2026-12-31
#### Features
- drive Codex and Claude Code in a terminal (#4) - ([07bbd82](https://github.com/bvc3at/determinalism/commit/07bbd82adcfe1688bcc2b04860410680083630e5)) - Di, bvc3at
- run scripted models for agents launched by other programs (#3) - ([ae58956](https://github.com/bvc3at/determinalism/commit/ae589560e4f213b383fe09f3ba4d573ea0722ca8)) - Di, bvc3at
- reject env entries that undo the isolation of a run - ([5fdd844](https://github.com/bvc3at/determinalism/commit/5fdd8440e9dd4ef2d73c62c0d00592e053894291)) - bvc3at
- run Claude Code with the same scenarios - ([86e744a](https://github.com/bvc3at/determinalism/commit/86e744a04f6431cea7470f6831ce1126508fdc48)) - bvc3at
- run codex exec in an isolated sandbox - ([84f038d](https://github.com/bvc3at/determinalism/commit/84f038d50c99ceaba4709f933c6b4cac791452bf)) - bvc3at
- serve scenarios with AIMock and verify the requests - ([f40cb89](https://github.com/bvc3at/determinalism/commit/f40cb8945dddc55e318d018074fe62f9157151fd)) - bvc3at
- describe model behavior as scenario data - ([5626ad9](https://github.com/bvc3at/determinalism/commit/5626ad95385cb13aa6b1a66767e311592f25ca9c)) - bvc3at
#### Bug Fixes
- report leftover processes that cleanup could not rule out - ([f0405d2](https://github.com/bvc3at/determinalism/commit/f0405d26deeab8fa16ff8806a527bd02e6b3f7cd)) - bvc3at
- reject the result of a command that is still running - ([9bc60e5](https://github.com/bvc3at/determinalism/commit/9bc60e5ab38bc46d0c4806db37ac5177423d0d5a)) - bvc3at
- stop processes left behind by a failed version check - ([b34cd70](https://github.com/bvc3at/determinalism/commit/b34cd70bea0779fe14e58bfa7568b16c67f916ed)) - bvc3at
- do not treat a reused agent PID as part of the run - ([69adfad](https://github.com/bvc3at/determinalism/commit/69adfad11c15840061ae580c2aea00e974556840)) - bvc3at
- stop a timed-out agent even when its processes cannot be listed - ([190d1a0](https://github.com/bvc3at/determinalism/commit/190d1a0f5a59c74261b8402b730253b559090591)) - bvc3at
- report unreadable artifact sources instead of skipping them - ([c7d3cae](https://github.com/bvc3at/determinalism/commit/c7d3caefc7cdd5b778149188eed194df18efb849)) - bvc3at
- reserve a requested artifact directory for one run - ([635af63](https://github.com/bvc3at/determinalism/commit/635af6310e06d7dacde7a28d7683af1c980abca9)) - bvc3at
- keep the run result when report.json cannot be saved - ([d165da6](https://github.com/bvc3at/determinalism/commit/d165da6b5315144c3d66e55afa40ef0b9f01d2f0)) - bvc3at
- keep the original error when the sandbox cannot be removed - ([65bf1eb](https://github.com/bvc3at/determinalism/commit/65bf1eb5c874274be2d5590b006f80f67fb6573d)) - bvc3at
- report filesystem and spawn failures before launch as SetupError - ([3489e5f](https://github.com/bvc3at/determinalism/commit/3489e5f63f83ce9c40591854373e781cf29601a3)) - bvc3at
- validate plain scenario objects passed to run() - ([b7ae7f5](https://github.com/bvc3at/determinalism/commit/b7ae7f52b4d77ad3981c8cb3e2f38c29c252ca5d)) - bvc3at
- do not match tool results without a string call ID - ([38e71b4](https://github.com/bvc3at/determinalism/commit/38e71b40fec3bde8c1490efc2a53ad24e950c44d)) - bvc3at
- list requests to unknown paths in arrival order - ([81c87df](https://github.com/bvc3at/determinalism/commit/81c87df9292e8cdd02576e158badb5004b14bd10)) - bvc3at
- require an exit status before a shell step completes - ([1de1ecf](https://github.com/bvc3at/determinalism/commit/1de1ecf7550a531ef01af4d6061b4564f368c741)) - bvc3at
- serve scenario steps strictly in order and only once - ([284dc76](https://github.com/bvc3at/determinalism/commit/284dc76affebb8f7915f241ebe900270278e45ee)) - bvc3at
- find leftover processes on Linux without ps - ([06b65e9](https://github.com/bvc3at/determinalism/commit/06b65e9a37b4e8a75e1648d3b536dfbdbfc6e0a6)) - bvc3at

- - -

Changelog generated by [cocogitto](https://github.com/cocogitto/cocogitto).