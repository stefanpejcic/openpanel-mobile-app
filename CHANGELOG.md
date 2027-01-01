# Changelog

## 1.2.0

- New look, the same as the OpenPanel website and panels: neutral colors, black buttons, one green, and the Geist font. Red is used only for errors, unreachable servers and removing.
- Added: dark mode that follows the phone, also for the start screen and for panels that follow the system theme.
- Added: a drawing on the empty server list.
- Changed: removing a server is now in its Edit screen, with the same confirmation as before.
- Changed: the server list shows the address without the username. The username is in Edit.
- Changed: errors are shown on the screen instead of in a popup. When connecting fails you can try again or edit the server right there.
- Added: you can go back to the list while the app is connecting.
- Fixed: OpenAdmin accounts with two-factor authentication could not connect to newer OpenAdmin versions. The app now opens the login page, where the code can be entered.
- Fixed: the forms scroll and stay above the keyboard on small phones and with large text.
- Fixed: the phone's back button on the add, edit and backup screens goes back to the list instead of leaving the app.
- Better support for screen readers and large text, and bigger touch areas.
- Saved servers and passwords are kept when you update.

## 1.1.1

- Fixed: connecting to an OpenAdmin server with API access disabled now says so, with where to enable it (OpenAdmin > Settings > API Access), instead of opening the login page.

## 1.1.0

- Added backup & restore: export saved servers and their logins to a password-encrypted file (via the share sheet), and import a previously exported file (with its password) to restore them or move them to another device. Accessible from the icon in the top-right of the server list.
- Added the ability to edit a saved server's details and login from the server list, instead of having to remove and re-add it.
- Fixed: connecting to an OpenAdmin server running a build old enough to predate the `/api/login` SSO handoff (or its CSRF exemption) no longer dead-ends with a raw "CSRF error" alert — the app now falls back to the normal login page instead.

## 1.0.0

- Initial release, rebranded to OpenPanel with dual OpenPanel/OpenAdmin server support.
