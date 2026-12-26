function naturalSortKey(name) {
  return String(name)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/(\d+)/g, (digits) => digits.padStart(12, "0"));
}

function naturalSortNames(names) {
  return Array.from(names, (name) => ({ name, key: naturalSortKey(name) }))
    .sort((a, b) => {
      if (a.key < b.key) return -1;
      if (a.key > b.key) return 1;
      return a.name.localeCompare(b.name, "ja");
    })
    .map(({ name }) => name);
}

module.exports = { naturalSortKey, naturalSortNames };
