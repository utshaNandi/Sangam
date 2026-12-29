import { useMemo } from 'react';
import StudyMaterialRef from './StudyMaterialRef.jsx';
import {
  buildStudyClassContext,
  buildStudyTeacherProfile,
  createSangamStudyRepository,
} from './sangamRepository.js';

export default function StudyMaterialHost({ group, userProfile, onExit }) {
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
    <StudyMaterialRef
      key={scopeKey}
      teacher={teacher}
      group={classroom}
      subjectId={group?.subjectId || null}
      repo={repo}
      onExit={onExit}
    />
  );
}

