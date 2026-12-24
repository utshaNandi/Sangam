import { useMemo } from 'react';

function getValidReport(stA, stB) {
  const report = stB?.similarityReport || stA?.similarityReport || null;
  if (!report || typeof report !== 'object') return null;
  if (
    typeof report.overallSimilarity !== 'number' ||
    !Number.isFinite(report.overallSimilarity) ||
    report.overallSimilarity < 0 ||
    report.overallSimilarity > 100
  ) {
    return null;
  }
  return report;
}

export function SimilarityCheckView({
  submittedStudents = [],
  onCompare,
  analysisState = null,
  analysisError = null
}) {
  const { pairs, studentScores, verifiedPairCount } = useMemo(() => {
    if (submittedStudents.length < 2) {
      return { pairs: [], studentScores: {}, verifiedPairCount: 0 };
    }

    const allPairs = [];
    const sScores = {};
    let verifiedCount = 0;

    for (let i = 0; i < submittedStudents.length; i++) {
      sScores[submittedStudents[i].id] = null;
    }

    for (let i = 0; i < submittedStudents.length; i++) {
      for (let j = i + 1; j < submittedStudents.length; j++) {
        const stA = submittedStudents[i];
        const stB = submittedStudents[j];
        const report = getValidReport(stA, stB);

        if (report) {
          verifiedCount++;
          const score = Math.round(report.overallSimilarity);
          allPairs.push({ stA, stB, score, report });
          if (sScores[stA.id] === null || score > sScores[stA.id]) {
            sScores[stA.id] = score;
          }
          if (sScores[stB.id] === null || score > sScores[stB.id]) {
            sScores[stB.id] = score;
          }
        }
      }
    }

    return {
      pairs: allPairs.sort((a, b) => b.score - a.score),
      studentScores: sScores,
      verifiedPairCount: verifiedCount
    };
  }, [submittedStudents]);

  const effectiveState = analysisState
    ? analysisState
    : verifiedPairCount > 0
      ? 'success'
      : 'unavailable';

  if (submittedStudents.length < 2) {
    return (
      <div className="bg-white/80 rounded-[24px] border border-[#D8D1C3] p-6 shadow-xs mt-6">
        <h3 className="text-lg font-bold text-[#171717] mb-2">AI Similarity Status</h3>
        <p className="text-sm text-[#858174] font-medium">
          Peer comparison is not yet possible. Waiting for at least two submissions.
        </p>
      </div>
    );
  }

  const badgeStyles = {
    loading: 'bg-[#F3D75E]/30 text-[#45380b] border-[#F3D75E]/50 animate-pulse',
    success: 'bg-[#A9BD78]/25 text-[#273811] border-[#A9BD78]/50',
    failed: 'bg-[#EFA9D1]/30 text-[#5e193c] border-[#EFA9D1]/60',
    unavailable: 'bg-white text-[#858174] border-[#D8D1C3]'
  };

  const badgeLabels = {
    loading: 'Analyzing...',
    success: 'Analysis available',
    failed: 'Analysis failed',
    unavailable: 'Analysis unavailable'
  };

  return (
    <div className="bg-white/80 rounded-[24px] border border-[#D8D1C3] p-6 shadow-xs mt-6">
      <div className="flex items-center justify-between gap-4 mb-4">
        <h3 className="text-lg font-bold text-[#171717]">AI Similarity Status</h3>
        <span className={`text-xs font-bold px-3 py-1 rounded-full border ${badgeStyles[effectiveState] || badgeStyles.unavailable}`}>
          {badgeLabels[effectiveState] || badgeLabels.unavailable}
        </span>
      </div>

      <p className="text-xs text-[#858174] font-medium mb-6 leading-relaxed">
        Scores appear only when produced by an authorized backend AI-assisted analysis.
        This feature does <strong className="text-[#171717]">not</strong> perform verified plagiarism detection against an external corpus.
      </p>

      {effectiveState === 'loading' && (
        <div className="p-4 rounded-xl border border-[#D8D1C3]/60 bg-[#FDFBF7] text-sm text-[#858174] font-medium">
          Running authorized similarity comparison on submitted documents...
        </div>
      )}

      {effectiveState === 'failed' && (
        <div className="p-4 rounded-xl border border-[#EFA9D1]/60 bg-[#F5E5EE]/40 text-sm text-[#5e193c] font-medium">
          {analysisError || 'Similarity analysis could not be completed. No scores were generated.'}
        </div>
      )}

      {effectiveState === 'unavailable' && (
        <div className="p-4 rounded-xl border border-[#D8D1C3]/60 bg-[#FDFBF7] text-sm text-[#858174] font-medium">
          No verified AI-assisted similarity reports are available for these {submittedStudents.length} submissions yet.
          Automated similarity comparison is disabled until an authorized AI provider is configured on the server.
        </div>
      )}

      {effectiveState === 'success' && verifiedPairCount > 0 && (
        <div className="space-y-8">
          <div>
            <h4 className="text-xs font-bold text-[#858174] mb-3 uppercase tracking-wider">
              {verifiedPairCount} Verified Comparison{verifiedPairCount === 1 ? '' : 's'}
            </h4>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {submittedStudents.slice(0, 10).map((st) => {
                const score = studentScores[st.id];
                const hasScore = typeof score === 'number';
                const isHigh = hasScore && score > 40;
                return (
                  <div
                    key={st.id}
                    className="flex items-center justify-between p-3.5 rounded-xl border border-[#D8D1C3]/60 bg-[#FDFBF7] hover:bg-[#F5E5EE]/50 transition-colors"
                  >
                    <span className="font-bold text-[#171717] text-sm">{st.name}</span>
                    <div className="flex items-center gap-3">
                      <span className={`text-sm font-bold ${isHigh ? 'text-[#a12052]' : 'text-[#858174]'}`}>
                        {hasScore ? `${score}%` : '—'}
                      </span>
                      <span
                        className={`text-[10px] uppercase tracking-wider font-bold px-2.5 py-1 rounded-lg border transition-all ${
                          isHigh
                            ? 'bg-[#EFA9D1]/30 text-[#5e193c] border-[#EFA9D1]/60 cursor-pointer hover:bg-[#EFA9D1]/50'
                            : 'bg-white border-[#D8D1C3] text-[#858174]'
                        }`}
                        onClick={() => {
                          if (isHigh) {
                            const pair = pairs.find((p) => p.score === score && (p.stA.id === st.id || p.stB.id === st.id));
                            if (pair && onCompare) onCompare(pair);
                          }
                        }}
                      >
                        {!hasScore ? 'Not analyzed' : (isHigh ? 'Review' : 'Low similarity')}
                      </span>
                    </div>
                  </div>
                );
              })}
              {submittedStudents.length > 10 && (
                <div className="p-3 text-sm font-medium text-[#858174] italic">
                  ...and {submittedStudents.length - 10} more
                </div>
              )}
            </div>
          </div>

          <div>
            <h4 className="text-xs font-bold text-[#858174] mb-3 uppercase tracking-wider">
              Pairwise Similarity Matrix (Top 5)
            </h4>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left border-collapse">
                <thead>
                  <tr>
                    <th className="p-2.5 border-b border-[#D8D1C3] text-[#858174] font-bold uppercase text-[10px]">Student</th>
                    {submittedStudents.slice(0, 5).map((s) => (
                      <th key={s.id} className="p-2.5 border-b border-[#D8D1C3] text-[#858174] font-bold uppercase text-[10px] truncate max-w-[80px]">
                        {s.name.split(' ')[0]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {submittedStudents.slice(0, 5).map((rowSt) => (
                    <tr key={rowSt.id} className="hover:bg-[#F5E5EE]/30 transition-colors">
                      <td className="p-2.5 border-b border-[#D8D1C3]/50 font-bold text-[#171717] text-xs truncate max-w-[100px]">
                        {rowSt.name}
                      </td>
                      {submittedStudents.slice(0, 5).map((colSt) => {
                        if (rowSt.id === colSt.id) {
                          return (
                            <td key={colSt.id} className="p-2.5 border-b border-[#D8D1C3]/50 text-[#858174]/40 text-center text-xs">
                              —
                            </td>
                          );
                        }
                        const pair = pairs.find(
                          (p) => (p.stA.id === rowSt.id && p.stB.id === colSt.id) || (p.stB.id === rowSt.id && p.stA.id === colSt.id)
                        );
                        if (!pair) {
                          return (
                            <td key={colSt.id} className="p-2.5 border-b border-[#D8D1C3]/50 text-[#858174]/60 text-center text-xs">
                              —
                            </td>
                          );
                        }
                        const isHigh = pair.score > 40;
                        return (
                          <td
                            key={colSt.id}
                            onClick={() => onCompare && onCompare(pair)}
                            className={`p-2.5 border-b border-[#D8D1C3]/50 text-center font-bold text-xs cursor-pointer hover:bg-[#F5E5EE] transition-colors ${
                              isHigh ? 'text-[#a12052] font-extrabold' : 'text-[#858174]'
                            }`}
                          >
                            {pair.score < 10 ? `0${pair.score}%` : `${pair.score}%`}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
