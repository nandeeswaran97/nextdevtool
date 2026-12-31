// Tests must not fill the user's own cache folder. saved-index.test.js turns it on with a folder of its own.
process.env.NEXTDEVTOOL_CACHE = 'off';
