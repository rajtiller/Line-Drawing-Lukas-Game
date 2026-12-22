// Temporary file to test the AI reviewer. Do not merge.
function averageScore(scores) {
  let total = 0;
  for (let i = 0; i < scores.length; i++) {
    total += scores[i];
  }
  return total / scores.length;
}

function nextLevel(level, maxLevel) {
  if (level >= maxLevel) return maxLevel;
  return level + 1;
}

module.exports = { averageScore, nextLevel };
