# Change Log of `open-collaboration-tools`

## v0.4.1 (Dec. 2026)

- Fixed an issue with terminal sharing on MacOS ([#235](https://github.com/eclipse-oct/open-collaboration-tools/pull/235)).

## v0.4.0 (Dec. 2026)

- Add terminal sharing ([#218](https://github.com/eclipse-oct/open-collaboration-tools/pull/218)).
- Improve document sync ([#211](https://github.com/eclipse-oct/open-collaboration-tools/pull/211)).
- Improve editor diff syncing ([#226](https://github.com/eclipse-oct/open-collaboration-tools/pull/226)).
- Do not re-broadcast updates received from other peers ([#223](https://github.com/eclipse-oct/open-collaboration-tools/pull/223)).
- Enable periodic resyncing by default and make it scale linearly with the number of peers ([#224](https://github.com/eclipse-oct/open-collaboration-tools/pull/224), [#229](https://github.com/eclipse-oct/open-collaboration-tools/pull/229)).

## v0.3.9 (Aug. 2026)

- Ability for other extensions to create or join rooms through oct.joinRoom/oct.createRoom or vscode URIs ([#205](https://github.com/eclipse-oct/open-collaboration-tools/pull/205))

## v0.3.8 (Jun. 2026)

- Add support for the OCT agent prototype ([#196](https://github.com/eclipse-oct/open-collaboration-tools/pull/196))

## v0.3.7 (Apr. 2026)

- Add a chat view ([#186](https://github.com/eclipse-oct/open-collaboration-tools/pull/186))

## v0.3.6 (Dez. 2025)

- Support connections from subpaths ([#182](https://github.com/eclipse-oct/open-collaboration-tools/pull/182))

## v0.3.5 (Nov. 2025)

- Display users that have a pending join request in the status view ([#158](https://github.com/eclipse-oct/open-collaboration-tools/pull/158)).
- Add an icon if the session view is used in a new view container ([#161](https://github.com/eclipse-oct/open-collaboration-tools/pull/161)).
- Implement allowlist for join requests ([#166](https://github.com/eclipse-oct/open-collaboration-tools/pull/166)).
- Fix an issue in the authentification related to URL paths ([#173](https://github.com/eclipse-oct/open-collaboration-tools/pull/173)).

## v0.3.4 (Jul. 2025)

- Fixed the extension to work in Code-Server applications ([#150](https://github.com/eclipse-oct/open-collaboration-tools/pull/150))

## v0.3.3 (Jun. 2025)

- Updated our extension logo again ([#146](https://github.com/eclipse-oct/open-collaboration-tools/pull/146)).

## v0.3.2 (Jun. 2025)

- Updated our extension logo to match the new OCT design ([#144](https://github.com/eclipse-oct/open-collaboration-tools/pull/144)).

## v0.3.1 (Apr. 2025)

- Shared documents are now using normalized line endings (`\n`) to prevent cross-platform issues ([#127](https://github.com/eclipse-oct/open-collaboration-tools/pull/127)).

## v0.3.0 (Apr. 2025)

- Session peers should now appear more consistently in the session view ([#40](https://github.com/eclipse-oct/open-collaboration-tools/pull/40)).
- The extension will no longer corrupt multi-root workspaces ([#101](https://github.com/eclipse-oct/open-collaboration-tools/pull/101)).
- Unverified login will now be handled inside of VS Code ([#98](https://github.com/eclipse-oct/open-collaboration-tools/pull/98)).
- Refactored the resyncing mechanism to prevent desync ([#107](https://github.com/eclipse-oct/open-collaboration-tools/pull/107)).
- Support readonly workspace sessions ([#114](https://github.com/eclipse-oct/open-collaboration-tools/pull/114)).
- Session codes can now contain the server URL ([#92](github.com/eclipse-oct/open-collaboration-tools/pull/92)).

## v0.2.0 (Aug. 2024)

- Added support for VSCode Web
- Redesigned the login and session join mechanism
- Improved workspace file handling
- Added localizations for all commonly used VS Code languages
- Enabled sharing binary files
- Fixed a few edge cases regarding editor desync

## v0.1.0 (Jul. 2024)

- Initial preview release
