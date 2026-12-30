// SPDX-License-Identifier: AGPL-3.0-or-later
// A plain XML DOM with a DOM-style XPath, for the reference XPath evaluator
// (openrosa-xpath-evaluator, test-only). It needs `XPathEvaluator`,
// `XPathResult` and the node classes as globals. @xmldom/xmldom parses the
// XML and `xpath` runs the XPath; no browser DOM (and so no HTML parser) is
// involved. Used only by the differential specs.
const xp = require('xpath');
const xmldom = require('@xmldom/xmldom');
const { DOMParser } = xmldom;

class XPathEvaluator {
  createExpression(expr, resolver) {
    return {
      evaluate: (node, type, result) => xp.evaluate(expr, node, resolver ?? null, type ?? xp.XPathResult.ANY_TYPE, result ?? null),
    };
  }
  evaluate(expr, node, resolver, type, result) {
    return xp.evaluate(expr, node, resolver ?? null, type ?? xp.XPathResult.ANY_TYPE, result ?? null);
  }
}

const g = globalThis;
g.XPathEvaluator = XPathEvaluator;
g.XPathResult = xp.XPathResult;
g.Node = xmldom.Node;
g.Element = xmldom.Element;
g.XPathException = g.XPathException ?? class XPathException extends Error {};
g.XPathExpression = g.XPathExpression ?? class XPathExpression {};

module.exports = {
  parse(xml) {
    return new DOMParser().parseFromString(xml, 'text/xml');
  },
};
