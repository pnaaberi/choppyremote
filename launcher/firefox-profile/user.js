// Settings for the dedicated Firefox profile behind the ChoppyRemote app
// window. The launcher copies this file into the profile on every start.
// The owner's normal Firefox profile is never touched.

// Load chrome/userChrome.css, which hides the tab strip and toolbars.
user_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);
// Let the desktop draw the title bar, so the window has normal controls.
user_pref("browser.tabs.inTitlebar", 0);

// Keys belong to the remote desktop: a tap on Alt must not open Firefox's
// menu bar, and Alt+letter must not open Firefox menus.
user_pref("ui.key.menuAccessKeyFocuses", false);
user_pref("ui.key.menuAccessKey", 0);

// Start straight on the page: no welcome tabs, default-browser question,
// session restore or "what's new" page.
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("startup.homepage_welcome_url", "");
user_pref("startup.homepage_welcome_url.additional", "");
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.startup.page", 0);
user_pref("browser.sessionstore.resume_from_crash", false);
user_pref("browser.tabs.warnOnClose", false);
user_pref("browser.warnOnQuitShortcut", false);
user_pref("trailhead.firstrun.didSeeAboutWelcome", true);
user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);

// This profile opens one private address; it has nothing to report.
user_pref("datareporting.healthreport.uploadEnabled", false);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
user_pref("app.shield.optoutstudies.enabled", false);

// Broadcast: the app window hides Firefox's toolbar, and Firefox anchors its
// "share your screen / microphone?" prompt to that toolbar, so the prompt was
// invisible and nothing happened. This profile only ever opens the owner's
// ChoppyRemote pages, so Firefox's own prompt is skipped here. KDE's
// screen-sharing dialog still asks which screen, and the page asks for the
// microphone only when the owner ticks it.
user_pref("media.navigator.permission.disabled", true);
