import { Component, useMemo } from 'react';
import StudyMaterialRef from './StudyMaterialRef.jsx';
import {
  buildStudyClassContext,
  buildStudyTeacherProfile,
  createSangamStudyRepository,
} from './sangamRepository.js';

class StudyMaterialErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error) {
    console.error('[StudyMaterial] Unexpected preview/view error:', error?.message || error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="sm-ref">
          <div className="sm-loading-center">
            <div style={{ textAlign: 'center', maxWidth: 420, padding: 24 }}>
              <p role="alert" style={{ color: '#944831', marginBottom: 14 }}>
                Unable to display Study Material right now. Your files are safe.
              </p>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  this.setState({ hasError: false });
                  this.props.onExit?.();
                }}
              >
                Back to Dashboard
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function StudyMaterialHost({ group, userProfile, onExit, onConsumeHandoff = null, onDriveMutated = null }) {
  const teacher = useMemo(
    () => buildStudyTeacherProfile(userProfile),
    [userProfile]
  );

  const classroom = useMemo(
    () => buildStudyClassContext(group, userProfile),
    [group, userProfile]
  );

  const repo = useMemo(
    () =>
      createSangamStudyRepository({
        teacher,
        group: classroom,
        explicitSubjectId: group?.subjectId || null,
      }),
    [teacher, classroom, group?.subjectId]
  );

  const scopeKey = `${teacher.id}|${classroom.id}|${group?.subjectId || ''}`;

  return (
    <StudyMaterialErrorBoundary onExit={onExit}>
      <StudyMaterialRef
        key={scopeKey}
        teacher={teacher}
        group={classroom}
        subjectId={group?.subjectId || null}
        handoff={group?.handoff || null}
        onConsumeHandoff={onConsumeHandoff}
        onDriveMutated={onDriveMutated}
        repo={repo}
        onExit={onExit}
      />
    </StudyMaterialErrorBoundary>
  );
}
