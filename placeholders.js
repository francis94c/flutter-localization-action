// Walk ICU argument headers and option bodies separately, so a plural branch
// like "one {Item}" is text while "one {{name}}" contains an argument.
export function placeholderSignature(value) {
  const found = [];
  let cursor = 0;

  function read(pattern) {
    const match = pattern.exec(value.slice(cursor));
    if (match) {
      cursor += match[0].length;
    }
    return match;
  }

  function message(nested) {
    while (cursor < value.length) {
      if (read(/^(?:''|'[{}#](?:''|[^'])*')/u)) {
        continue;
      }
      const char = value[cursor++];
      if (char === '}' && nested) {
        return true;
      }
      if (char === '{' && !argument()) {
        return false;
      }
      if (char === '}') {
        return false;
      }
    }
    return !nested;
  }

  function argument() {
    const header = read(/^\s*([^\s{},]+)\s*(?:\}|,\s*([^\s{},]+)\s*)/u);
    if (!header) {
      return false;
    }
    const [, name, type] = header;
    found.push(JSON.stringify([name, type ?? null]));
    if (!type) {
      return true;
    }
    if (!['plural', 'selectordinal', 'select'].includes(type)) {
      return Boolean(read(/^(?:,[^{}]*)?\}/u));
    }
    if (!read(/^,\s*(?:offset:\s*\d+\s*)?/u)) {
      return false;
    }
    const selectors = [];
    while (!read(/^\s*\}/u)) {
      const option = read(/^\s*([^\s{},]+)\s*\{/u);
      if (!option || !message(true)) {
        return false;
      }
      // Explicit numeric branches and select keys are semantic. Locale-specific
      // plural categories can differ across languages.
      if (type === 'select' || option[1].startsWith('=') || option[1] === 'other') {
        selectors.push(option[1]);
      }
    }
    found.push(JSON.stringify([name, type, selectors.sort()]));
    return selectors.includes('other');
  }

  return message(false) ? JSON.stringify(found.sort()) : null;
}
