SOURCES := extension.js prefs.js core.js displayConfig.js windowState.js \
           workspaceModel.js dynamicWorkspaces.js desktopWorkspaceAnimation.js \
           independentWorkspaces.js monitorDesktopUi.js panelMirrors.js \
           nativeOverview.js nativeSwitcher.js switcherAnimation.js scrollModel.js ui.js
PACKAGE_SOURCES := $(SOURCES) metadata.json stylesheet.css \
                   schemas/org.gnome.shell.extensions.open-spaces.gschema.xml \
                   COPYING LICENSE.md

.PHONY: check pack pack-source-list

check:
	@set -e; for src in $(SOURCES); do node --input-type=module --check < "$$src"; done
	glib-compile-schemas --strict --dry-run schemas

# Build a fresh archive so removed files cannot survive an earlier build.
pack: check
	@mkdir -p dist
	@set -eu; \
	  uuid=$$(node -p "require('./metadata.json').uuid"); \
	  tmp=$$(mktemp dist/.pack.XXXXXX); \
	  trap 'rm -f "$$tmp"' EXIT; \
	  unset ZIP ZIPOPT; \
	  zip -qX - $(PACKAGE_SOURCES) > "$$tmp"; \
	  test -s "$$tmp"; \
	  mv "$$tmp" "dist/$$uuid.shell-extension.zip"; \
	  echo "dist/$$uuid.shell-extension.zip"

pack-source-list:
	@printf '%s\n' $(PACKAGE_SOURCES)
