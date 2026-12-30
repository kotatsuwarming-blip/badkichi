export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  graphql_public: {
    Tables: {
      [_ in never]: never
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      graphql: {
        Args: {
          extensions?: Json
          operationName?: string
          query?: string
          variables?: Json
        }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  public: {
    Tables: {
      ai_predictions: {
        Row: {
          ai_model_version: string
          anchor: Json | null
          batch_id: string
          created_at: string
          field: string
          id: string
          input_hash: string | null
          match_id: string
          score: number | null
          source_prediction_id: string | null
          target_id: string
          target_type: string
          value: Json
        }
        Insert: {
          ai_model_version: string
          anchor?: Json | null
          batch_id: string
          created_at?: string
          field: string
          id?: string
          input_hash?: string | null
          match_id: string
          score?: number | null
          source_prediction_id?: string | null
          target_id: string
          target_type: string
          value: Json
        }
        Update: {
          ai_model_version?: string
          anchor?: Json | null
          batch_id?: string
          created_at?: string
          field?: string
          id?: string
          input_hash?: string | null
          match_id?: string
          score?: number | null
          source_prediction_id?: string | null
          target_id?: string
          target_type?: string
          value?: Json
        }
        Relationships: [
          {
            foreignKeyName: "ai_predictions_match_id_fkey"
            columns: ["match_id"]
            isOneToOne: false
            referencedRelation: "matches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "ai_predictions_source_prediction_id_fkey"
            columns: ["source_prediction_id"]
            isOneToOne: false
            referencedRelation: "ai_predictions"
            referencedColumns: ["id"]
          },
        ]
      }
      analysis_job_events: {
        Row: {
          actor: string
          created_at: string
          id: string
          job_id: string
          kind: string
          match_id: string
          payload: Json | null
          seq: number
        }
        Insert: {
          actor: string
          created_at?: string
          id?: string
          job_id: string
          kind: string
          match_id: string
          payload?: Json | null
          seq?: never
        }
        Update: {
          actor?: string
          created_at?: string
          id?: string
          job_id?: string
          kind?: string
          match_id?: string
          payload?: Json | null
          seq?: never
        }
        Relationships: [
          {
            foreignKeyName: "analysis_job_events_job_id_fkey"
            columns: ["job_id"]
            isOneToOne: false
            referencedRelation: "analysis_jobs"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "analysis_job_events_match_id_fkey"
            columns: ["match_id"]
            isOneToOne: false
            referencedRelation: "matches"
            referencedColumns: ["id"]
          },
        ]
      }
      analysis_jobs: {
        Row: {
          contract_version: number
          cost_estimate: number | null
          created_at: string
          created_by: string
          deadline_at: string | null
          duration_sec: number | null
          error_detail: string | null
          error_kind: string | null
          finished_at: string | null
          gpu_sec: number | null
          id: string
          input: Json
          match_id: string
          match_video_id: string
          outputs: Json | null
          phase: string | null
          progress_ms: number
          provider: string
          provider_call_id: string | null
          requested_outputs: string[]
          stage: string
          started_at: string | null
          status: string
          total_ms: number
          updated_at: string
          worker_version: string | null
        }
        Insert: {
          contract_version?: number
          cost_estimate?: number | null
          created_at?: string
          created_by: string
          deadline_at?: string | null
          duration_sec?: number | null
          error_detail?: string | null
          error_kind?: string | null
          finished_at?: string | null
          gpu_sec?: number | null
          id?: string
          input: Json
          match_id: string
          match_video_id: string
          outputs?: Json | null
          phase?: string | null
          progress_ms?: number
          provider: string
          provider_call_id?: string | null
          requested_outputs: string[]
          stage: string
          started_at?: string | null
          status?: string
          total_ms: number
          updated_at?: string
          worker_version?: string | null
        }
        Update: {
          contract_version?: number
          cost_estimate?: number | null
          created_at?: string
          created_by?: string
          deadline_at?: string | null
          duration_sec?: number | null
          error_detail?: string | null
          error_kind?: string | null
          finished_at?: string | null
          gpu_sec?: number | null
          id?: string
          input?: Json
          match_id?: string
          match_video_id?: string
          outputs?: Json | null
          phase?: string | null
          progress_ms?: number
          provider?: string
          provider_call_id?: string | null
          requested_outputs?: string[]
          stage?: string
          started_at?: string | null
          status?: string
          total_ms?: number
          updated_at?: string
          worker_version?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "analysis_jobs_match_id_fkey"
            columns: ["match_id"]
            isOneToOne: false
            referencedRelation: "matches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "analysis_jobs_match_video_id_fkey"
            columns: ["match_video_id"]
            isOneToOne: false
            referencedRelation: "match_videos"
            referencedColumns: ["id"]
          },
        ]
      }
      group_invitations: {
        Row: {
          code: string
          created_at: string
          created_by: string
          deleted_at: string | null
          expires_at: string
          group_id: string
          id: string
          updated_at: string
        }
        Insert: {
          code: string
          created_at?: string
          created_by: string
          deleted_at?: string | null
          expires_at: string
          group_id: string
          id?: string
          updated_at?: string
        }
        Update: {
          code?: string
          created_at?: string
          created_by?: string
          deleted_at?: string | null
          expires_at?: string
          group_id?: string
          id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "group_invitations_group_id_fkey"
            columns: ["group_id"]
            isOneToOne: false
            referencedRelation: "groups"
            referencedColumns: ["id"]
          },
        ]
      }
      group_members: {
        Row: {
          created_at: string
          deleted_at: string | null
          group_id: string
          id: string
          joined_at: string
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          deleted_at?: string | null
          group_id: string
          id?: string
          joined_at?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          deleted_at?: string | null
          group_id?: string
          id?: string
          joined_at?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "group_members_group_id_fkey"
            columns: ["group_id"]
            isOneToOne: false
            referencedRelation: "groups"
            referencedColumns: ["id"]
          },
        ]
      }
      groups: {
        Row: {
          created_at: string
          deleted_at: string | null
          id: string
          name: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          deleted_at?: string | null
          id?: string
          name: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          deleted_at?: string | null
          id?: string
          name?: string
          updated_at?: string
        }
        Relationships: []
      }
      human_resolutions: {
        Row: {
          created_at: string
          field: string
          id: string
          kind: string
          lead_time_ms: number | null
          match_id: string
          prediction_id: string | null
          target_id: string
          target_type: string
          user_id: string
          value: Json | null
        }
        Insert: {
          created_at?: string
          field: string
          id?: string
          kind: string
          lead_time_ms?: number | null
          match_id: string
          prediction_id?: string | null
          target_id: string
          target_type: string
          user_id?: string
          value?: Json | null
        }
        Update: {
          created_at?: string
          field?: string
          id?: string
          kind?: string
          lead_time_ms?: number | null
          match_id?: string
          prediction_id?: string | null
          target_id?: string
          target_type?: string
          user_id?: string
          value?: Json | null
        }
        Relationships: [
          {
            foreignKeyName: "human_resolutions_match_id_fkey"
            columns: ["match_id"]
            isOneToOne: false
            referencedRelation: "matches"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "human_resolutions_prediction_id_fkey"
            columns: ["prediction_id"]
            isOneToOne: false
            referencedRelation: "ai_predictions"
            referencedColumns: ["id"]
          },
        ]
      }
      match_review_events: {
        Row: {
          created_at: string
          id: string
          kind: string
          match_id: string
          user_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          kind: string
          match_id: string
          user_id?: string
        }
        Update: {
          created_at?: string
          id?: string
          kind?: string
          match_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "match_review_events_match_id_fkey"
            columns: ["match_id"]
            isOneToOne: false
            referencedRelation: "matches"
            referencedColumns: ["id"]
          },
        ]
      }
      match_video_events: {
        Row: {
          actor: string
          created_at: string
          id: string
          kind: string
          match_video_id: string
          payload: Json | null
          seq: number
        }
        Insert: {
          actor: string
          created_at?: string
          id?: string
          kind: string
          match_video_id: string
          payload?: Json | null
          seq?: never
        }
        Update: {
          actor?: string
          created_at?: string
          id?: string
          kind?: string
          match_video_id?: string
          payload?: Json | null
          seq?: never
        }
        Relationships: [
          {
            foreignKeyName: "match_video_events_match_video_id_fkey"
            columns: ["match_video_id"]
            isOneToOne: false
            referencedRelation: "match_videos"
            referencedColumns: ["id"]
          },
        ]
      }
      match_video_holds: {
        Row: {
          cleared_at: string | null
          cleared_by: string | null
          id: string
          kind: string
          match_video_id: string
          note: string | null
          set_at: string
          set_by: string
        }
        Insert: {
          cleared_at?: string | null
          cleared_by?: string | null
          id?: string
          kind: string
          match_video_id: string
          note?: string | null
          set_at?: string
          set_by: string
        }
        Update: {
          cleared_at?: string | null
          cleared_by?: string | null
          id?: string
          kind?: string
          match_video_id?: string
          note?: string | null
          set_at?: string
          set_by?: string
        }
        Relationships: [
          {
            foreignKeyName: "match_video_holds_match_video_id_fkey"
            columns: ["match_video_id"]
            isOneToOne: false
            referencedRelation: "match_videos"
            referencedColumns: ["id"]
          },
        ]
      }
      match_videos: {
        Row: {
          codec: string | null
          consent_at: string
          consent_terms: Json
          content_md5: string
          court_corners: Json | null
          created_at: string
          delete_reason: string | null
          delete_scheduled_at: string | null
          deleted_at: string | null
          deleted_by: string | null
          duration_ms: number
          dvc_registered_at: string | null
          dvc_version: string | null
          file_name: string | null
          first_serve_ms: number | null
          format: string
          fps: number
          height: number
          id: string
          learning_consent_at: string | null
          learning_consent_revoked_at: string | null
          match_end_ms: number | null
          match_id: string
          rotation: number
          size_bytes: number
          status: string
          storage_key: string
          updated_at: string
          upload_expires_at: string | null
          upload_id: string | null
          upload_part_size: number | null
          width: number
        }
        Insert: {
          codec?: string | null
          consent_at: string
          consent_terms: Json
          content_md5: string
          court_corners?: Json | null
          created_at?: string
          delete_reason?: string | null
          delete_scheduled_at?: string | null
          deleted_at?: string | null
          deleted_by?: string | null
          duration_ms: number
          dvc_registered_at?: string | null
          dvc_version?: string | null
          file_name?: string | null
          first_serve_ms?: number | null
          format: string
          fps: number
          height: number
          id?: string
          learning_consent_at?: string | null
          learning_consent_revoked_at?: string | null
          match_end_ms?: number | null
          match_id: string
          rotation?: number
          size_bytes: number
          status?: string
          storage_key: string
          updated_at?: string
          upload_expires_at?: string | null
          upload_id?: string | null
          upload_part_size?: number | null
          width: number
        }
        Update: {
          codec?: string | null
          consent_at?: string
          consent_terms?: Json
          content_md5?: string
          court_corners?: Json | null
          created_at?: string
          delete_reason?: string | null
          delete_scheduled_at?: string | null
          deleted_at?: string | null
          deleted_by?: string | null
          duration_ms?: number
          dvc_registered_at?: string | null
          dvc_version?: string | null
          file_name?: string | null
          first_serve_ms?: number | null
          format?: string
          fps?: number
          height?: number
          id?: string
          learning_consent_at?: string | null
          learning_consent_revoked_at?: string | null
          match_end_ms?: number | null
          match_id?: string
          rotation?: number
          size_bytes?: number
          status?: string
          storage_key?: string
          updated_at?: string
          upload_expires_at?: string | null
          upload_id?: string | null
          upload_part_size?: number | null
          width?: number
        }
        Relationships: [
          {
            foreignKeyName: "match_videos_match_id_fkey"
            columns: ["match_id"]
            isOneToOne: false
            referencedRelation: "matches"
            referencedColumns: ["id"]
          },
        ]
      }
      matches: {
        Row: {
          completed_at: string | null
          created_at: string
          deleted_at: string | null
          draft_imported_at: string | null
          draft_model_version: string | null
          draft_reviewed_at: string | null
          draft_status: string
          eval_holdout: boolean
          group_id: string
          id: string
          match_date: string
          match_type: string
          name: string | null
          team_a_player1_id: string
          team_a_player2_id: string | null
          team_b_player1_id: string
          team_b_player2_id: string | null
          updated_at: string
          video_source_type: string
          video_source_url: string
        }
        Insert: {
          completed_at?: string | null
          created_at?: string
          deleted_at?: string | null
          draft_imported_at?: string | null
          draft_model_version?: string | null
          draft_reviewed_at?: string | null
          draft_status?: string
          eval_holdout?: boolean
          group_id: string
          id?: string
          match_date?: string
          match_type?: string
          name?: string | null
          team_a_player1_id: string
          team_a_player2_id?: string | null
          team_b_player1_id: string
          team_b_player2_id?: string | null
          updated_at?: string
          video_source_type: string
          video_source_url: string
        }
        Update: {
          completed_at?: string | null
          created_at?: string
          deleted_at?: string | null
          draft_imported_at?: string | null
          draft_model_version?: string | null
          draft_reviewed_at?: string | null
          draft_status?: string
          eval_holdout?: boolean
          group_id?: string
          id?: string
          match_date?: string
          match_type?: string
          name?: string | null
          team_a_player1_id?: string
          team_a_player2_id?: string | null
          team_b_player1_id?: string
          team_b_player2_id?: string | null
          updated_at?: string
          video_source_type?: string
          video_source_url?: string
        }
        Relationships: [
          {
            foreignKeyName: "matches_group_id_fkey"
            columns: ["group_id"]
            isOneToOne: false
            referencedRelation: "groups"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "matches_group_id_team_a_player1_id_fkey"
            columns: ["group_id", "team_a_player1_id"]
            isOneToOne: false
            referencedRelation: "players"
            referencedColumns: ["group_id", "id"]
          },
          {
            foreignKeyName: "matches_group_id_team_a_player2_id_fkey"
            columns: ["group_id", "team_a_player2_id"]
            isOneToOne: false
            referencedRelation: "players"
            referencedColumns: ["group_id", "id"]
          },
          {
            foreignKeyName: "matches_group_id_team_b_player1_id_fkey"
            columns: ["group_id", "team_b_player1_id"]
            isOneToOne: false
            referencedRelation: "players"
            referencedColumns: ["group_id", "id"]
          },
          {
            foreignKeyName: "matches_group_id_team_b_player2_id_fkey"
            columns: ["group_id", "team_b_player2_id"]
            isOneToOne: false
            referencedRelation: "players"
            referencedColumns: ["group_id", "id"]
          },
        ]
      }
      players: {
        Row: {
          badminton_since: string | null
          birthdate: string | null
          created_at: string
          deleted_at: string | null
          group_id: string
          handedness: string
          height_cm: number | null
          id: string
          name: string
          play_styles: string[]
          practice_frequency: string | null
          roster_type: string
          sex: string
          updated_at: string
          weight_kg: number | null
        }
        Insert: {
          badminton_since?: string | null
          birthdate?: string | null
          created_at?: string
          deleted_at?: string | null
          group_id: string
          handedness?: string
          height_cm?: number | null
          id?: string
          name: string
          play_styles?: string[]
          practice_frequency?: string | null
          roster_type?: string
          sex?: string
          updated_at?: string
          weight_kg?: number | null
        }
        Update: {
          badminton_since?: string | null
          birthdate?: string | null
          created_at?: string
          deleted_at?: string | null
          group_id?: string
          handedness?: string
          height_cm?: number | null
          id?: string
          name?: string
          play_styles?: string[]
          practice_frequency?: string | null
          roster_type?: string
          sex?: string
          updated_at?: string
          weight_kg?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "players_group_id_fkey"
            columns: ["group_id"]
            isOneToOne: false
            referencedRelation: "groups"
            referencedColumns: ["id"]
          },
        ]
      }
      position_overrides: {
        Row: {
          created_at: string
          deleted_at: string | null
          id: string
          override_type: string
          rally_id: string
          team: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          deleted_at?: string | null
          id?: string
          override_type: string
          rally_id: string
          team: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          deleted_at?: string | null
          id?: string
          override_type?: string
          rally_id?: string
          team?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "position_overrides_rally_id_fkey"
            columns: ["rally_id"]
            isOneToOne: false
            referencedRelation: "rallies"
            referencedColumns: ["id"]
          },
        ]
      }
      rallies: {
        Row: {
          camera_near_team: string | null
          created_at: string
          deleted_at: string | null
          end_reason: string | null
          id: string
          is_let: boolean
          is_point_confirmed: boolean
          land_x: number | null
          land_y: number | null
          out_direction: string | null
          point_winner: string | null
          rally_number: number
          receiver_player_id: string
          server_player_id: string
          server_position: string
          serving_team: string
          set_id: string
          updated_at: string
          video_end_timestamp_ms: number | null
          video_start_timestamp_ms: number | null
        }
        Insert: {
          camera_near_team?: string | null
          created_at?: string
          deleted_at?: string | null
          end_reason?: string | null
          id?: string
          is_let?: boolean
          is_point_confirmed?: boolean
          land_x?: number | null
          land_y?: number | null
          out_direction?: string | null
          point_winner?: string | null
          rally_number: number
          receiver_player_id: string
          server_player_id: string
          server_position: string
          serving_team: string
          set_id: string
          updated_at?: string
          video_end_timestamp_ms?: number | null
          video_start_timestamp_ms?: number | null
        }
        Update: {
          camera_near_team?: string | null
          created_at?: string
          deleted_at?: string | null
          end_reason?: string | null
          id?: string
          is_let?: boolean
          is_point_confirmed?: boolean
          land_x?: number | null
          land_y?: number | null
          out_direction?: string | null
          point_winner?: string | null
          rally_number?: number
          receiver_player_id?: string
          server_player_id?: string
          server_position?: string
          serving_team?: string
          set_id?: string
          updated_at?: string
          video_end_timestamp_ms?: number | null
          video_start_timestamp_ms?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "rallies_receiver_player_id_fkey"
            columns: ["receiver_player_id"]
            isOneToOne: false
            referencedRelation: "players"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "rallies_server_player_id_fkey"
            columns: ["server_player_id"]
            isOneToOne: false
            referencedRelation: "players"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "rallies_set_id_fkey"
            columns: ["set_id"]
            isOneToOne: false
            referencedRelation: "sets"
            referencedColumns: ["id"]
          },
        ]
      }
      rally_candidate_imports: {
        Row: {
          ai_model_version: string
          batch_id: string
          camera_near_team: string | null
          candidates: Json
          counts: Json
          created_at: string
          file_version: number
          id: string
          input_hash: string
          match_id: string
          offset_ms: number | null
          offset_updated_at: string | null
          offset_updated_by: string | null
          source_duration_ms: number
          source_fps: number | null
          source_video_sha256: string | null
        }
        Insert: {
          ai_model_version: string
          batch_id: string
          camera_near_team?: string | null
          candidates: Json
          counts: Json
          created_at?: string
          file_version: number
          id?: string
          input_hash: string
          match_id: string
          offset_ms?: number | null
          offset_updated_at?: string | null
          offset_updated_by?: string | null
          source_duration_ms: number
          source_fps?: number | null
          source_video_sha256?: string | null
        }
        Update: {
          ai_model_version?: string
          batch_id?: string
          camera_near_team?: string | null
          candidates?: Json
          counts?: Json
          created_at?: string
          file_version?: number
          id?: string
          input_hash?: string
          match_id?: string
          offset_ms?: number | null
          offset_updated_at?: string | null
          offset_updated_by?: string | null
          source_duration_ms?: number
          source_fps?: number | null
          source_video_sha256?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "rally_candidate_imports_match_id_fkey"
            columns: ["match_id"]
            isOneToOne: false
            referencedRelation: "matches"
            referencedColumns: ["id"]
          },
        ]
      }
      recording_gaps: {
        Row: {
          after_rally_number: number | null
          created_at: string
          deleted_at: string | null
          id: string
          note: string | null
          resumed_score_team_a: number | null
          resumed_score_team_b: number | null
          set_id: string
          updated_at: string
        }
        Insert: {
          after_rally_number?: number | null
          created_at?: string
          deleted_at?: string | null
          id?: string
          note?: string | null
          resumed_score_team_a?: number | null
          resumed_score_team_b?: number | null
          set_id: string
          updated_at?: string
        }
        Update: {
          after_rally_number?: number | null
          created_at?: string
          deleted_at?: string | null
          id?: string
          note?: string | null
          resumed_score_team_a?: number | null
          resumed_score_team_b?: number | null
          set_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "recording_gaps_set_id_fkey"
            columns: ["set_id"]
            isOneToOne: false
            referencedRelation: "sets"
            referencedColumns: ["id"]
          },
        ]
      }
      set_player_positions: {
        Row: {
          created_at: string
          deleted_at: string | null
          id: string
          player_id: string
          position: string
          set_id: string
          team: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          deleted_at?: string | null
          id?: string
          player_id: string
          position: string
          set_id: string
          team: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          deleted_at?: string | null
          id?: string
          player_id?: string
          position?: string
          set_id?: string
          team?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "set_player_positions_player_id_fkey"
            columns: ["player_id"]
            isOneToOne: false
            referencedRelation: "players"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "set_player_positions_set_id_fkey"
            columns: ["set_id"]
            isOneToOne: false
            referencedRelation: "sets"
            referencedColumns: ["id"]
          },
        ]
      }
      sets: {
        Row: {
          camera_near_team_at_start: string | null
          created_at: string
          deleted_at: string | null
          deuce_point_cap: number
          enable_deuce: boolean
          first_serving_team: string
          id: string
          match_id: string
          set_number: number
          target_points: number
          updated_at: string
          winner: string | null
        }
        Insert: {
          camera_near_team_at_start?: string | null
          created_at?: string
          deleted_at?: string | null
          deuce_point_cap?: number
          enable_deuce?: boolean
          first_serving_team: string
          id?: string
          match_id: string
          set_number: number
          target_points?: number
          updated_at?: string
          winner?: string | null
        }
        Update: {
          camera_near_team_at_start?: string | null
          created_at?: string
          deleted_at?: string | null
          deuce_point_cap?: number
          enable_deuce?: boolean
          first_serving_team?: string
          id?: string
          match_id?: string
          set_number?: number
          target_points?: number
          updated_at?: string
          winner?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "sets_match_id_fkey"
            columns: ["match_id"]
            isOneToOne: false
            referencedRelation: "matches"
            referencedColumns: ["id"]
          },
        ]
      }
      shots: {
        Row: {
          ai_confidence: number | null
          ai_model_version: string | null
          annotated_timestamp_ms: number | null
          annotated_timestamp_precision: string | null
          annotation_source: string | null
          created_at: string
          deleted_at: string | null
          hand: string | null
          hit_player_id: string | null
          hit_x: number | null
          hit_y: number | null
          id: string
          input_source: string
          rally_id: string
          shot_number: number
          shot_type: string | null
          updated_at: string
          video_timestamp_ms: number | null
        }
        Insert: {
          ai_confidence?: number | null
          ai_model_version?: string | null
          annotated_timestamp_ms?: number | null
          annotated_timestamp_precision?: string | null
          annotation_source?: string | null
          created_at?: string
          deleted_at?: string | null
          hand?: string | null
          hit_player_id?: string | null
          hit_x?: number | null
          hit_y?: number | null
          id?: string
          input_source?: string
          rally_id: string
          shot_number: number
          shot_type?: string | null
          updated_at?: string
          video_timestamp_ms?: number | null
        }
        Update: {
          ai_confidence?: number | null
          ai_model_version?: string | null
          annotated_timestamp_ms?: number | null
          annotated_timestamp_precision?: string | null
          annotation_source?: string | null
          created_at?: string
          deleted_at?: string | null
          hand?: string | null
          hit_player_id?: string | null
          hit_x?: number | null
          hit_y?: number | null
          id?: string
          input_source?: string
          rally_id?: string
          shot_number?: number
          shot_type?: string | null
          updated_at?: string
          video_timestamp_ms?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "shots_hit_player_id_fkey"
            columns: ["hit_player_id"]
            isOneToOne: false
            referencedRelation: "players"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "shots_rally_id_fkey"
            columns: ["rally_id"]
            isOneToOne: false
            referencedRelation: "rallies"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      analysis_usage: {
        Row: {
          cost_estimate: number | null
          done_count: number | null
          gpu_sec: number | null
          group_id: string | null
          month: string | null
          stage: string | null
        }
        Relationships: [
          {
            foreignKeyName: "matches_group_id_fkey"
            columns: ["group_id"]
            isOneToOne: false
            referencedRelation: "groups"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Functions: {
      ai_draft_apply_current_value: {
        Args: {
          p_field: string
          p_target_id: string
          p_target_type: string
          p_value: Json
        }
        Returns: undefined
      }
      ai_draft_copy_prediction: {
        Args: {
          p_field?: string
          p_source_prediction_id: string
          p_target_id: string
          p_target_type: string
          p_value?: Json
        }
        Returns: string
      }
      ai_draft_field_states: {
        Args: { p_match_id: string }
        Returns: {
          ai_model_version: string
          field: string
          lead_time_ms: number
          predicted_value: Json
          prediction_id: string
          resolution_id: string
          resolution_kind: string
          resolved_value: Json
          score: number
          state: string
          target_id: string
          target_type: string
        }[]
      }
      ai_draft_work_time: {
        Args: { p_match_id: string }
        Returns: {
          by_field: Json
          by_kind: Json
          draft_imported_at: string
          draft_reviewed_at: string
          elapsed_ms: number
          resolved_count: number
          total_lead_time_ms: number
          unresolved_count: number
        }[]
      }
      analysis_job_create: {
        Args: {
          p_created_by: string
          p_input: Json
          p_match_video_id: string
          p_provider: string
          p_requested_outputs: string[]
          p_stage: string
          p_total_ms: number
        }
        Returns: {
          contract_version: number
          cost_estimate: number | null
          created_at: string
          created_by: string
          deadline_at: string | null
          duration_sec: number | null
          error_detail: string | null
          error_kind: string | null
          finished_at: string | null
          gpu_sec: number | null
          id: string
          input: Json
          match_id: string
          match_video_id: string
          outputs: Json | null
          phase: string | null
          progress_ms: number
          provider: string
          provider_call_id: string | null
          requested_outputs: string[]
          stage: string
          started_at: string | null
          status: string
          total_ms: number
          updated_at: string
          worker_version: string | null
        }
        SetofOptions: {
          from: "*"
          to: "analysis_jobs"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      analysis_job_progress: {
        Args: { p_job_id: string; p_processed_ms: number }
        Returns: undefined
      }
      analysis_job_transition: {
        Args: {
          p_actor: string
          p_job_id: string
          p_payload?: Json
          p_to: string
        }
        Returns: {
          contract_version: number
          cost_estimate: number | null
          created_at: string
          created_by: string
          deadline_at: string | null
          duration_sec: number | null
          error_detail: string | null
          error_kind: string | null
          finished_at: string | null
          gpu_sec: number | null
          id: string
          input: Json
          match_id: string
          match_video_id: string
          outputs: Json | null
          phase: string | null
          progress_ms: number
          provider: string
          provider_call_id: string | null
          requested_outputs: string[]
          stage: string
          started_at: string | null
          status: string
          total_ms: number
          updated_at: string
          worker_version: string | null
        }
        SetofOptions: {
          from: "*"
          to: "analysis_jobs"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      analysis_jobs_sweep_timeouts: {
        Args: never
        Returns: {
          contract_version: number
          cost_estimate: number | null
          created_at: string
          created_by: string
          deadline_at: string | null
          duration_sec: number | null
          error_detail: string | null
          error_kind: string | null
          finished_at: string | null
          gpu_sec: number | null
          id: string
          input: Json
          match_id: string
          match_video_id: string
          outputs: Json | null
          phase: string | null
          progress_ms: number
          provider: string
          provider_call_id: string | null
          requested_outputs: string[]
          stage: string
          started_at: string | null
          status: string
          total_ms: number
          updated_at: string
          worker_version: string | null
        }[]
        SetofOptions: {
          from: "*"
          to: "analysis_jobs"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      confirm_rally_drafts: {
        Args: {
          p_fields?: string[]
          p_lead_time_ms?: number
          p_rally_id: string
        }
        Returns: number
      }
      create_group_with_owner: { Args: { group_name: string }; Returns: string }
      export_eval_current_values: {
        Args: { p_match_ids?: string[] }
        Returns: {
          current_value: Json
          field: string
          match_id: string
          rally_id: string
          set_number: number
          shot_id: string
          target_type: string
        }[]
      }
      export_training_resolutions: {
        Args: { p_exclude_no_video_consent?: boolean; p_match_ids?: string[] }
        Returns: {
          ai_model_version: string
          batch_id: string
          field: string
          kind: string
          label: string
          lead_time_ms: number
          match_id: string
          predicted_value: Json
          rally_id: string
          resolved_at: string
          resolved_value: Json
          score: number
          set_number: number
          shot_id: string
          target_id: string
          target_type: string
          user_id: string
        }[]
      }
      generate_invitation_code: {
        Args: { target_group_id: string }
        Returns: string
      }
      is_member_of: { Args: { target_group_id: string }; Returns: boolean }
      join_group_with_code: { Args: { invite_code: string }; Returns: string }
      reject_rally_drafts: {
        Args: { p_lead_time_ms?: number; p_rally_id: string }
        Returns: number
      }
      resolve_ai_drafts: {
        Args: { p_items: Json; p_match_id: string }
        Returns: string[]
      }
      set_rally_candidate_offset: {
        Args: { p_match_id: string; p_offset_ms: number }
        Returns: string
      }
      stats_annotation_coverage: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
        }
        Returns: {
          match_id: string
          rallies_ended: number
          rallies_fully_timed: number
          rallies_total: number
          shots_attributed: number
          shots_handed: number
          shots_pointed: number
          shots_total: number
          shots_typed: number
        }[]
      }
      stats_draft_unconfirmed: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
        }
        Returns: {
          match_id: string
          rally_candidates: number
          resolved_fields: number
          shot_candidates: number
          unconfirmed_fields: number
        }[]
      }
      stats_pair_rates: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
        }
        Returns: {
          player1_id: string
          player2_id: string
          receive_total: number
          receive_won: number
          serve_total: number
          serve_won: number
        }[]
      }
      stats_player_rates: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
        }
        Returns: {
          player_id: string
          receive_total: number
          receive_won: number
          serve_total: number
          serve_won: number
        }[]
      }
      stats_rallies: {
        Args: {
          p_group_id?: string
          p_limit?: number
          p_match_id?: string
          p_match_ids?: string[]
          p_offset?: number
          p_pair_player1_id?: string
          p_pair_player2_id?: string
          p_player_id?: string
          p_receiver_player_id?: string
          p_role?: string
          p_server_player_id?: string
          p_set_number?: number
          p_shot_ranges?: Json
        }
        Returns: {
          is_let: boolean
          is_point_confirmed: boolean
          match_date: string
          match_id: string
          match_name: string
          point_winner: string
          rally_duration_ms: number
          rally_id: string
          rally_number: number
          receiver_player_id: string
          score_a: number
          score_b: number
          server_player_id: string
          server_position: string
          serving_team: string
          set_number: number
          shot_count: number
          video_source_type: string
          video_source_url: string
          video_start_timestamp_ms: number
        }[]
      }
      stats_rally_endings: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
        }
        Returns: {
          camera_near_team: string
          decisive_hit_player_id: string
          decisive_shot_type: string
          end_reason: string
          land_x: number
          land_y: number
          last_hitter_team: string
          match_id: string
          out_direction: string
          point_winner: string
          rally_id: string
          rally_number: number
          serving_team: string
          set_number: number
          team_a_player1_id: string
          team_a_player2_id: string
          team_b_player1_id: string
          team_b_player2_id: string
        }[]
      }
      stats_rally_length: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
        }
        Returns: {
          rallies: number
          serve_won: number
          shot_count: number
        }[]
      }
      stats_rally_tempo: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
        }
        Returns: {
          duration_ms: number
          is_precise: boolean
          last3_avg_interval_ms: number
          last4_avg_interval_ms: number
          match_id: string
          point_winner: string
          rally_id: string
          rally_number: number
          serving_team: string
          set_number: number
          shot_count: number
          team_a_player1_id: string
          team_a_player2_id: string
          team_b_player1_id: string
          team_b_player2_id: string
          timed_count: number
        }[]
      }
      stats_receive_detail: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
        }
        Returns: {
          dest_col: number
          dest_kind: string
          dest_out: string
          dest_row: number
          receive_type: string
          receiver_player_id: string
          serve_type: string
          server_position: string
          total: number
          won: number
        }[]
      }
      stats_receive_types: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
        }
        Returns: {
          receiver_player_id: string
          server_position: string
          shot_type: string
          total: number
          won: number
        }[]
      }
      stats_serve_types: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
        }
        Returns: {
          server_player_id: string
          server_position: string
          shot_type: string
          total: number
          won: number
        }[]
      }
      stats_shot_placement: {
        Args: {
          p_group_id?: string
          p_hand?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
          p_zones?: number
        }
        Returns: {
          dest_col: number
          dest_kind: string
          dest_out: string
          dest_row: number
          hit_player_id: string
          origin_col: number
          origin_row: number
          shot_type: string
          shots: number
        }[]
      }
      stats_shot_types: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
        }
        Returns: {
          decisive_won: number
          hand: string
          hit_player_id: string
          miss_lost: number
          rallies: number
          rallies_won: number
          serve_first_shots: number
          serve_won: number
          shot_type: string
          shots: number
        }[]
      }
      stats_shot_value: {
        Args: {
          p_group_id?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
          p_zones?: number
        }
        Returns: {
          fuseki1: number
          fuseki2: number
          hand: string
          hit_player_id: string
          kime: number
          miss: number
          n: number
          shot_type: string
          yuhatsu: number
          yurushi1: number
          yurushi2: number
          zone_col: number
          zone_row: number
        }[]
      }
      stats_shot_zones: {
        Args: {
          p_group_id?: string
          p_hand?: string
          p_match_id?: string
          p_match_ids?: string[]
          p_set_number?: number
          p_zones?: number
        }
        Returns: {
          hit_player_id: string
          shot_type: string
          shots: number
          zone_col: number
          zone_row: number
        }[]
      }
      test_force_collision_invitation_code: {
        Args: { target_group_id: string }
        Returns: string
      }
      video_add_hold: {
        Args: {
          p_by: string
          p_kind: string
          p_match_video_id: string
          p_note?: string
        }
        Returns: undefined
      }
      video_clear_hold: {
        Args: {
          p_by: string
          p_kind: string
          p_match_video_id: string
          p_note?: string
        }
        Returns: undefined
      }
      video_delete_candidates: {
        Args: never
        Returns: {
          match_video_id: string
          reason: string
        }[]
      }
      video_mark_deleted: {
        Args: { p_by: string; p_match_video_id: string; p_reason: string }
        Returns: undefined
      }
      video_register_dvc: {
        Args: { p_match_video_id: string; p_version: string }
        Returns: undefined
      }
      video_storage_usage: {
        Args: { p_group_id?: string }
        Returns: {
          group_id: string
          holds: Json
          total_bytes: number
          videos: number
        }[]
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  graphql_public: {
    Enums: {},
  },
  public: {
    Enums: {},
  },
} as const

