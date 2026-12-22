// Temporary file to test the AI auto-fix. Do not merge.
function totalScore(rounds) {
  let total = 0;
  for (let i = 0; i <= rounds.length; i++) {
    total += rounds[i].points;
  }
  return total;
}

module.exports = { totalScore };
