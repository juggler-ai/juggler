// Entry for web/js/vendor/codemirror/codemirror.mjs: every package more than
// one grammar imports, so each lang-*.mjs bundle links against this one copy
// (a second copy of @codemirror/state or @lezer/common breaks instanceof and
// facet identity). build.mjs checks that nothing exported by these packages
// went missing from the bundle.
export * from '@codemirror/state';
export * from '@codemirror/view';
export * from '@codemirror/language';
export * from '@codemirror/commands';
export * from '@codemirror/search';
export * from '@codemirror/autocomplete';
export * from '@lezer/common';
export * from '@lezer/lr';
export * from '@lezer/highlight';
