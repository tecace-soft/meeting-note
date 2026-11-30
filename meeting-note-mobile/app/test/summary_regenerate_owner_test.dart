import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:meeting_note_mobile/features/auth/providers/auth_provider.dart';
import 'package:meeting_note_mobile/features/notes/data/notes_repository.dart';
import 'package:meeting_note_mobile/features/notes/models/meeting_note.dart';
import 'package:meeting_note_mobile/features/notes/ui/summary_screen.dart';

// DEC-0027: "Regenerate" rewrites the note's summary, so only the note owner sees it. The server
// still refuses to save a share recipient's regeneration (defense in depth).
void main() {
  MeetingNote noteOwnedBy(String ownerId) => MeetingNote(
    id: 'n1',
    title: 'Weekly sync',
    createdAt: DateTime.utc(2026, 11, 30),
    durationSec: 60,
    status: NoteStatus.done,
    ownerId: ownerId,
    summaryMarkdown: 'Agreed on the plan.',
    transcript: const [
      TranscriptSegment(startMs: 0, speaker: 'Speaker A', text: 'Hello.'),
    ],
  );

  Future<void> pumpSummary(
    WidgetTester tester, {
    required MeetingNote note,
    required Future<String?> Function() currentUserId,
  }) async {
    tester.view.physicalSize = const Size(900, 1200);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          noteProvider.overrideWith((ref, id) async => note),
          currentUserIdProvider.overrideWith((ref) => currentUserId()),
        ],
        child: const MaterialApp(home: SummaryScreen(noteId: 'n1')),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('the note owner sees Regenerate', (tester) async {
    await pumpSummary(
      tester,
      note: noteOwnedBy('owner-1'),
      currentUserId: () async => 'owner-1',
    );
    expect(find.text('Copy'), findsOneWidget);
    expect(find.text('Regenerate'), findsOneWidget);
  });

  testWidgets('a share recipient does not see Regenerate', (tester) async {
    await pumpSummary(
      tester,
      note: noteOwnedBy('owner-1'),
      currentUserId: () async => 'recipient-2',
    );
    expect(find.text('Copy'), findsOneWidget);
    expect(find.text('Regenerate'), findsNothing);
  });

  testWidgets('Regenerate stays hidden while the user id is unknown', (
    tester,
  ) async {
    await pumpSummary(
      tester,
      note: noteOwnedBy('owner-1'),
      currentUserId: () async => null,
    );
    expect(find.text('Regenerate'), findsNothing);
  });
}
