# Bookend build targets.
#
# Version lives in manifest.json — the Chrome extension manifest, which
# the Web Store reads as the source of truth.

NAME       := bookend
MANIFEST   := manifest.json
PKG_FILES  := manifest.json background.js \
              options.html options.css options.js \
              viewer.html viewer.css viewer.js \
              lib icons

.PHONY: help zip bump-patch bump-minor bump-major release clean

help:
	@VERSION=$$(python3 -c "import json; print(json.load(open('$(MANIFEST)'))['version'])"); \
	echo "Bookend — current version: $$VERSION"; \
	echo ""; \
	echo "Targets:"; \
	echo "  make zip          Build $(NAME)-v<version>.zip from current sources"; \
	echo "  make bump-patch   Bump patch in $(MANIFEST)  (0.1.0 -> 0.1.1)"; \
	echo "  make bump-minor   Bump minor in $(MANIFEST)  (0.1.0 -> 0.2.0)"; \
	echo "  make bump-major   Bump major in $(MANIFEST)  (0.1.0 -> 1.0.0)"; \
	echo "  make release      Bump patch then build zip"; \
	echo "  make clean        Remove built zips"

zip:
	@VERSION=$$(python3 -c "import json; print(json.load(open('$(MANIFEST)'))['version'])"); \
	OUT="$(NAME)-v$$VERSION.zip"; \
	rm -f "$$OUT"; \
	zip -r "$$OUT" $(PKG_FILES) -x "*.DS_Store" > /dev/null; \
	echo "Built $$OUT ($$(du -h $$OUT | cut -f1))"

bump-patch:
	@python3 -c "import json; p='$(MANIFEST)'; m=json.load(open(p)); v=[int(x) for x in m['version'].split('.')]; v[2]+=1; m['version']='.'.join(str(x) for x in v); f=open(p,'w'); json.dump(m,f,indent=2); f.write('\n'); print('$(MANIFEST): version ->', m['version'])"

bump-minor:
	@python3 -c "import json; p='$(MANIFEST)'; m=json.load(open(p)); v=[int(x) for x in m['version'].split('.')]; v[1]+=1; v[2]=0; m['version']='.'.join(str(x) for x in v); f=open(p,'w'); json.dump(m,f,indent=2); f.write('\n'); print('$(MANIFEST): version ->', m['version'])"

bump-major:
	@python3 -c "import json; p='$(MANIFEST)'; m=json.load(open(p)); v=[int(x) for x in m['version'].split('.')]; v[0]+=1; v[1]=0; v[2]=0; m['version']='.'.join(str(x) for x in v); f=open(p,'w'); json.dump(m,f,indent=2); f.write('\n'); print('$(MANIFEST): version ->', m['version'])"

release: bump-patch zip

clean:
	@rm -f $(NAME)-v*.zip
	@echo "Cleaned built zips"
